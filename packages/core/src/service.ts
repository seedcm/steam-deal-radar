import { regionCurrency } from "./format";
import {
  MAX_TRANSLATE_CHUNKS,
  buildGoogleUrl,
  buildLibreTranslateBody,
  buildMyMemoryUrl,
  buildOpenAIBody,
  normalizeOpenAIEndpoint,
  parseGoogleTranslate,
  parseLibreTranslate,
  parseMyMemory,
  parseOpenAIResponse,
  splitForTranslation,
  type TranslationResult,
} from "./translate";
import { planNotifications, markNotified } from "./reminders";
import {
  buildAppDetailsUrl,
  buildCatalogUrl,
  buildDealsUrl,
  buildFeaturedUrl,
  buildGamesUrl,
  buildProfileUrl,
  buildReviewsMoreUrl,
  buildStoreSearchUrl,
  buildReviewsUrl,
  buildStoreAppUrl,
  buildUserDataUrl,
  buildWishlistDataUrl,
  explainCartUnavailable,
  parseAddToCartForm,
  parseUserData,
  parseAppDetails,
  parseFeaturedSpecials,
  parseSearchPayload,
  parseSearchPayloadAll,
  parseCartLineItems,
  parseGamesXml,
  parseProfileXml,
  parseReviewsHtml,
  parseStoreSearch,
  parseWishlistData,
} from "./steam";
import type { RadarStore } from "./store";
import type {
  AddToCartResult,
  AppNotification,
  Deal,
  HttpClient,
  LibraryGame,
  Meta,
  RefreshResult,
  ReviewPage,
  SearchHit,
  Settings,
  Snapshot,
  SteamAccount,
  SteamMarks,
  WatchEntry,
  WatchQuote,
  WishlistItem,
} from "./types";
import { mapLimit } from "./util";

export interface RadarServiceOptions {
  http: HttpClient;
  store: RadarStore;
  notify?: (notification: AppNotification) => void | Promise<void>;
  now?: () => number;
  version?: string;
  platform?: Meta["platform"];
}

const MAX_WATCH_PRICE_CHECKS = 40;

function toQuote(deal: Deal, at: number): WatchQuote {
  return {
    appId: deal.appId,
    name: deal.name,
    price: deal.finalPrice ?? 0,
    originalPrice: deal.originalPrice,
    discount: deal.discountPercent,
    at,
    image: deal.image,
    storeUrl: deal.storeUrl,
    priceText: deal.finalPriceText,
    currency: deal.currency,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * 折扣数据引擎：负责抓取、合并、历史最低价、提醒规划与持久化。
 * 与平台无关 —— Electron 主进程和鸿蒙 ArkTS 端都复用同一套逻辑。
 */
export class RadarService {
  readonly store: RadarStore;
  private http: HttpClient;
  private notify: (notification: AppNotification) => void | Promise<void>;
  private now: () => number;
  private version: string;
  private platform: Meta["platform"];
  private inflight: Promise<RefreshResult> | null = null;
  private inflightKey: string | null = null;
  private inflightToken: object | null = null;
  private refreshing = false;
  private succeeded = false;
  private lastError: string | null = null;

  constructor(options: RadarServiceOptions) {
    this.store = options.store;
    this.http = options.http;
    this.notify = options.notify ?? (() => {});
    this.now = options.now ?? Date.now;
    this.version = options.version ?? "0.0.0";
    this.platform = options.platform ?? "web";
  }

  async init(): Promise<void> {
    await this.store.load();
    this.lastError = this.store.state.lastRefreshError;
  }

  snapshot(): Snapshot {
    const settings = this.store.settings;
    const base = this.store.state.lastRefreshAt ?? this.now();
    return this.store.snapshot({
      appVersion: this.version,
      platform: this.platform,
      refreshing: this.refreshing,
      source: this.store.deals.length ? (this.succeeded ? "live" : "cache") : "empty",
      lastRefreshError: this.lastError,
      nextRefreshAt: base + settings.refreshMinutes * 60_000,
    });
  }

  /** 手动/定时/启动刷新。同一批设置下的并发调用复用同一个任务。 */
  refresh(): Promise<RefreshResult> {
    const key = this.settingsKey();
    if (this.inflight && this.inflightKey === key) return this.inflight;
    // 区域/语言/页数在刷新途中被改掉时，不能把旧区域结果当新区域用：等上一轮结束再按新设置抓一次
    return this.startRefresh(key, this.inflight ?? undefined);
  }

  private settingsKey(): string {
    const { country, language, fetchPages } = this.store.settings;
    return `${country}|${language}|${fetchPages}`;
  }

  private startRefresh(key: string, after?: Promise<RefreshResult>): Promise<RefreshResult> {
    const token = {};
    this.inflightKey = key;
    this.inflightToken = token;
    this.refreshing = true;
    const task: Promise<RefreshResult> = (async () => {
      if (after) await after.catch(() => undefined);
      return this.doRefresh();
    })()
      .catch(async (error) => {
        this.lastError = errorMessage(error);
        this.store.state.lastRefreshError = this.lastError;
        await this.store.flush().catch(() => undefined);
        return {
          ok: false,
          error: this.lastError,
          dealCount: this.store.deals.length,
          newLowCount: 0,
          notifications: [],
          finishedAt: this.now(),
        } satisfies RefreshResult;
      })
      .finally(() => {
        if (this.inflightToken === token) {
          this.inflight = null;
          this.inflightKey = null;
          this.inflightToken = null;
          this.refreshing = false;
        }
      });
    this.inflight = task;
    return task;
  }

  private async doRefresh(): Promise<RefreshResult> {
    const startedAt = this.now();
    const settings = this.store.settings;
    const opts = { country: settings.country, language: settings.language };
    const currency = regionCurrency(settings.country);
    const lowestBefore = { ...this.store.state.lowest };

    const pages = Array.from({ length: settings.fetchPages }, (_, index) => index);
    const fetchErrors: string[] = [];
    const pageResults = await mapLimit(pages, 3, async (page) => {
      try {
        const body = await this.http(buildDealsUrl(opts, page));
        return parseSearchPayload(body, currency);
      } catch (error) {
        const message = errorMessage(error);
        fetchErrors.push(message);
        console.warn(`[radar] 抓取第 ${page + 1} 页失败: ${message}`);
        return [] as Deal[];
      }
    });

    let deals = pageResults.flat();
    const featured = await this.http(buildFeaturedUrl(opts))
      .then((body) => parseFeaturedSpecials(JSON.parse(body)))
      .catch(() => [] as Deal[]);

    // 有任何一页失败都算“不完整刷新”：保留旧缓存，并如实上报，而不是悄悄把列表缩小
    const partial = fetchErrors.length > 0;
    if (deals.length === 0) deals = featured;
    deals = this.decorate(deals, featured);

    if (deals.length === 0) {
      const detail = fetchErrors[0] ? `（${fetchErrors[0]}）` : "";
      this.lastError = `无法从 Steam 获取折扣数据${detail}，请检查网络或代理后重试`;
      this.store.state.lastRefreshError = this.lastError;
      await this.store.flush().catch(() => undefined);
      return {
        ok: false,
        error: this.lastError,
        dealCount: this.store.deals.length,
        newLowCount: 0,
        notifications: [],
        finishedAt: this.now(),
      };
    }

    const quotes: Record<string, WatchQuote> = {};
    const dealById = new Map(deals.map((deal) => [deal.appId, deal]));
    const watchlist = this.store.watchlist;

    for (const entry of watchlist) {
      const deal = dealById.get(entry.appId);
      if (deal && deal.finalPrice != null) quotes[entry.appId] = toQuote(deal, startedAt);
    }

    // 不在当页折扣列表里的关注项，逐个查询详情以刷新价格
    const extraDeals: Deal[] = [];
    const missing = watchlist.filter((entry) => !quotes[entry.appId]).slice(0, MAX_WATCH_PRICE_CHECKS);
    await mapLimit(missing, 3, async (entry) => {
      try {
        const body = await this.http(buildAppDetailsUrl(entry.appId, opts));
        const deal = parseAppDetails(body, entry.appId);
        if (!deal) return;
        extraDeals.push(deal);
        if (deal.finalPrice != null) quotes[entry.appId] = toQuote(deal, this.now());
      } catch (error) {
        console.warn(`[radar] 刷新关注项 ${entry.appId} 失败: ${errorMessage(error)}`);
      }
    });

    for (const deal of deals) {
      if (deal.finalPrice != null) this.store.recordPrice(deal.appId, deal.finalPrice, deal.discountPercent, deal.currency ?? currency);
    }
    for (const quote of Object.values(quotes)) {
      this.store.recordPrice(quote.appId, quote.price, quote.discount, quote.currency ?? currency);
    }

    for (const quote of Object.values(quotes)) this.store.setQuote(quote);

    const previous = new Map(this.store.deals.map((deal) => [deal.appId, deal]));
    const merged = deals.map((deal) => {
      const old = previous.get(deal.appId);
      return old ? { ...old, ...compact(deal) } : deal;
    });
    const mergedIds = new Set(merged.map((deal) => deal.appId));
    for (const extra of extraDeals) if (!mergedIds.has(extra.appId)) merged.push(extra);
    // 部分页面失败时合并而不是替换，避免把没抓到的折扣从缓存里抹掉
    if (partial) {
      this.store.mergeDeals(merged);
    } else {
      this.store.setDeals(merged);
      // 完整刷新后清掉已不在列表、也没关注的游戏的历史，避免状态文件无限膨胀
      this.store.prunePriceHistory(new Set([...merged.map((deal) => deal.appId), ...watchlist.map((entry) => entry.appId)]));
    }

    const notifications = planNotifications({ watchlist, quotes, lowestBefore, settings, now: startedAt });
    for (const notification of notifications) {
      const quote = quotes[notification.appId];
      const entry = watchlist.find((item) => item.appId === notification.appId);
      if (entry && quote) this.store.updateWatch(entry.appId, markNotified(entry, notification, quote, startedAt));
      try {
        await this.notify(notification);
      } catch (error) {
        console.warn("[radar] 系统通知发送失败", error);
      }
    }

    let newLowCount = 0;
    for (const deal of deals) {
      const low = lowestBefore[String(deal.appId)];
      if (deal.finalPrice != null && low != null && deal.finalPrice < low) newLowCount += 1;
    }

    const partialError = partial
      ? `部分页面抓取失败（${fetchErrors.length}/${pages.length}），已保留上次数据：${fetchErrors[0]}`
      : null;
    this.succeeded = true;
    this.lastError = partialError;
    this.store.state.lastRefreshAt = startedAt;
    this.store.state.lastRefreshError = partialError;
    await this.store.flush();

    return {
      ok: !partial,
      error: partialError ?? undefined,
      dealCount: this.store.deals.length,
      newLowCount,
      notifications,
      finishedAt: startedAt,
    };
  }

  /** 合并首页特惠里的截止时间，并补全缺失的平台/价格字段 */
  private decorate(deals: Deal[], featured: Deal[]): Deal[] {
    const featuredById = new Map(featured.map((deal) => [deal.appId, deal]));
    const seen = new Set<number>();
    const out: Deal[] = [];
    for (const deal of deals) {
      if (seen.has(deal.appId)) continue;
      seen.add(deal.appId);
      const extra = featuredById.get(deal.appId);
      out.push(extra ? { ...deal, discountEndsAt: extra.discountEndsAt ?? deal.discountEndsAt } : deal);
    }
    for (const deal of featured) {
      if (seen.has(deal.appId) || !deal.discountPercent) continue;
      seen.add(deal.appId);
      out.push(deal);
    }
    return out;
  }

  async search(term: string): Promise<SearchHit[]> {
    const query = term.trim();
    if (query.length < 2) return [];
    const opts = { country: this.store.settings.country, language: this.store.settings.language };
    const body = await this.http(buildStoreSearchUrl(query, opts));
    return parseStoreSearch(JSON.parse(body));
  }

  /** 评价详情：Steam 官方「最有帮助」排序，next 为上一页返回的分页参数 */
  async reviews(appId: number, next?: Record<string, string>, language?: string): Promise<ReviewPage> {
    const url = next ? buildReviewsMoreUrl(appId, next) : buildReviewsUrl(appId, language);
    const html = await this.http(url);
    return parseReviewsHtml(html);
  }

  /** 翻译：默认用内置免费引擎（MyMemory / Google），也可用用户配置的 LibreTranslate / OpenAI 兼容接口 */
  async translate(text: string, target = "zh-CN"): Promise<TranslationResult> {
    const source = text.trim();
    if (!source) return { text: "", engine: "none" };

    const provider = this.store.settings.translationProvider;
    if (provider === "libretranslate" || provider === "openai") {
      return this.translateWithCustomProvider(source, target, provider);
    }

    const chunks = splitForTranslation(source).slice(0, MAX_TRANSLATE_CHUNKS);

    try {
      const parts: string[] = [];
      for (const chunk of chunks) {
        const parsed = parseMyMemory(await this.http(buildMyMemoryUrl(chunk, target)));
        if (!parsed) throw new Error("MyMemory 返回异常");
        parts.push(parsed);
      }
      return { text: parts.join("\n"), engine: "MyMemory" };
    } catch (primaryError) {
      try {
        const parsed = parseGoogleTranslate(await this.http(buildGoogleUrl(source.slice(0, 4500), target)));
        if (parsed) return { text: parsed, engine: "Google" };
      } catch {
        /* 两个都失败时抛出统一提示 */
      }
      console.warn("[radar] 翻译失败", primaryError);
      throw new Error("免费翻译服务暂时不可用，请检查网络后再试");
    }
  }

  /** 用户自定义翻译源：LibreTranslate（本地/自建）或 OpenAI 兼容接口（Ollama、LM Studio、付费 API） */
  private async translateWithCustomProvider(
    source: string,
    target: string,
    provider: "libretranslate" | "openai",
  ): Promise<TranslationResult> {
    const settings = this.store.settings;
    const endpoint = settings.translationEndpoint.trim();
    if (!endpoint) throw new Error("请先在「设置 → 翻译」里填写自定义翻译接口地址");

    const chunks = splitForTranslation(source, 1500).slice(0, 4);
    const parts: string[] = [];

    for (const chunk of chunks) {
      if (provider === "libretranslate") {
        const body = buildLibreTranslateBody(chunk, target, settings.translationApiKey || undefined);
        const response = await this.http(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        });
        const parsed = parseLibreTranslate(response);
        if (!parsed) throw new Error("LibreTranslate 返回了无法识别的内容，请检查接口地址");
        parts.push(parsed);
      } else {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (settings.translationApiKey) headers.authorization = `Bearer ${settings.translationApiKey}`;
        const body = buildOpenAIBody(chunk, target, settings.translationModel);
        const response = await this.http(normalizeOpenAIEndpoint(endpoint), { method: "POST", headers, body });
        const parsed = parseOpenAIResponse(response);
        if (!parsed) throw new Error("OpenAI 兼容接口返回了无法识别的内容，请检查地址、模型或 Key");
        parts.push(parsed);
      }
    }

    return {
      text: parts.join("\n"),
      engine: provider === "libretranslate" ? "LibreTranslate" : "OpenAI 兼容",
    };
  }

  /** 全部游戏目录（含非打折），specials=0，按好评排序；free 只看免费，category 按 Steam 标签 id 筛选 */
  async catalog(term = "", page = 0, options?: { free?: boolean; category?: number }): Promise<Deal[]> {
    const settings = this.store.settings;
    const currency = regionCurrency(settings.country);
    const free = Boolean(options?.free);
    const category = options?.category;
    const out: Deal[] = [];
    let current = page;
    // Steam 已不再服务端支持匿名按标签过滤，这里按 tagIds 在客户端筛选，多翻几页凑够结果
    while (current < page + 8) {
      const body = await this.http(
        buildCatalogUrl({ country: settings.country, language: settings.language }, current, 100, term, free),
      );
      const parsed = parseSearchPayloadAll(body, currency);
      if (parsed.length === 0) break;
      const matched = category ? parsed.filter((deal) => deal.tagIds?.includes(category)) : parsed;
      out.push(...matched);
      if (!category || out.length >= 100) break;
      current += 1;
    }
    return out;
  }

  private fxCache: { at: number; rates: Record<string, number> } | null = null;

  /** 汇率（各币种兑 1 USD），供界面做「约等于」换算；失败返回 null */
  async fxRates(): Promise<Record<string, number> | null> {
    const now = Date.now();
    if (this.fxCache && now - this.fxCache.at < 6 * 3_600_000) return this.fxCache.rates;
    const sources = [
      "https://open.er-api.com/v6/latest/USD",
      "https://api.frankfurter.dev/v1/latest?base=USD",
    ];
    for (const url of sources) {
      try {
        const body = await this.http(url);
        const json = JSON.parse(body) as { rates?: Record<string, number> };
        if (json.rates && Object.keys(json.rates).length > 0) {
          this.fxCache = { at: now, rates: json.rates };
          return json.rates;
        }
      } catch {
        // 尝试下一个数据源
      }
    }
    return this.fxCache?.rates ?? null;
  }

  async steamProfile(steamId: string): Promise<SteamAccount> {
    const body = await this.http(buildProfileUrl(steamId));
    const parsed = parseProfileXml(body);
    if (!parsed) throw new Error("无法读取 Steam 账号信息，请检查账号是否存在");
    return { ...parsed, loggedInAt: Date.now() };
  }

  async steamLibrary(steamId: string): Promise<LibraryGame[]> {
    const body = await this.http(buildGamesUrl(steamId));
    if (!/<gamesList/.test(body)) {
      if (/<html|Sign in|login/i.test(body) || /profile is not public/i.test(body)) {
        throw new Error("游戏库未公开：请在 Steam 隐私设置中把「游戏详情」设为公开后重试");
      }
      throw new Error("无法读取游戏库，请检查网络后重试");
    }
    return parseGamesXml(body);
  }

  async steamWishlist(steamId: string): Promise<WishlistItem[]> {
    const seen = new Set<number>();
    const items: WishlistItem[] = [];
    for (let page = 0; page < 6; page += 1) {
      const body = await this.http(buildWishlistDataUrl(steamId, page));
      if (/<html|Sign in|login/i.test(body) || /"success"\s*:\s*2/.test(body)) {
        throw new Error("愿望单未公开：请在 Steam 隐私设置中把「愿望单」设为公开后重试");
      }
      const parsed = parseWishlistData(body);
      if (parsed.length === 0) break;
      for (const item of parsed) {
        if (seen.has(item.appId)) continue;
        seen.add(item.appId);
        items.push(item);
      }
      if (parsed.length < 60) break;
    }
    return items;
  }

  /** 打开详情时按需拉取简介等信息 */
  /** 用中文区参数拉一次详情，用于非中文区时展示中文名 */
  async loadDetailsZh(appId: number): Promise<Deal | null> {
    const body = await this.http(buildAppDetailsUrl(appId, { country: "cn", language: "schinese" }));
    const deal = parseAppDetails(body, appId);
    if (!deal) return null;
    // 只借用中文名：人民币价格不能写回当前区域的缓存
    const existing = this.store.deals.find((item) => item.appId === appId);
    if (!existing) return deal;
    const patched: Deal = { ...existing, name: deal.name };
    this.store.mergeDeals([patched]);
    this.store.scheduleSave();
    return patched;
  }

  /**
   * 登录后的收藏/购物车标记。
   * 优先用登录态的 dynamicstore/userdata（购物车 + 愿望单一次拿全，也不要求愿望单公开）；
   * 会话失效时退回「公开 wishlistdata + 购物车页面」的旧路径。
   */
  async steamMarks(steamId: string): Promise<SteamMarks> {
    let wishlistIds: number[] = [];
    let cartIds: number[] = [];
    let fromUserData = false;
    try {
      const data = parseUserData(await this.http(buildUserDataUrl(Date.now())));
      if (data) {
        wishlistIds = data.wishlistIds;
        cartIds = data.cartIds;
        fromUserData = true;
      }
    } catch {
      fromUserData = false;
    }
    if (!fromUserData) {
      try {
        wishlistIds = (await this.steamWishlist(steamId)).map((item) => item.appId);
      } catch {
        wishlistIds = [];
      }
      try {
        cartIds = parseCartLineItems(await this.http("https://store.steampowered.com/cart/"));
      } catch {
        cartIds = [];
      }
    }
    const marks: SteamMarks = { wishlistIds, cartIds, at: Date.now() };
    this.store.setSteamMarks(marks);
    return marks;
  }

  /**
   * 把游戏加入 Steam 购物车：先读应用页拿到该区域的 packageid 与会话 sessionid，
   * 再按网页上「添加至购物车」按钮的方式 POST /cart/addtocart。
   * 用的是登录窗口留下的商店 Cookie（net.fetch 默认会话），所以购物车跟着账号走，
   * Steam 客户端里也能看到。
   */
  async addToCart(appId: number): Promise<AddToCartResult> {
    const pageUrl = buildStoreAppUrl(appId);
    const page = await this.http(pageUrl);
    const form = parseAddToCartForm(page);
    if (!form) throw new Error(explainCartUnavailable(page));
    const body = new URLSearchParams({
      snr: form.snr || "1_5_9__403",
      originating_snr: form.originatingSnr || "1_direct-navigation__",
      action: "add_to_cart",
      sessionid: form.sessionid,
      subid: form.subid,
    }).toString();
    const cartHtml = await this.http("https://store.steampowered.com/cart/addtocart?redirect=1", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        // 浏览器提交表单一定带这两个头，Steam 会检查来源
        referer: pageUrl,
        origin: "https://store.steampowered.com",
      },
      body,
    });
    let cartIds = await this.readCartIds(cartHtml);
    if (!cartIds.includes(appId)) {
      // userdata 可能比写入慢一拍，再确认一次
      await new Promise((resolve) => setTimeout(resolve, 400));
      cartIds = await this.readCartIds();
    }
    if (!cartIds.includes(appId)) {
      if (/id="login_form"|Please sign in/i.test(cartHtml)) {
        throw new Error("Steam 登录状态已失效，请到「账号」页重新登录后再试");
      }
      throw new Error("Steam 没有把这款游戏加进购物车：可能当前区域不可购买、已在库中，或稍后重试");
    }
    const previous = this.store.steamMarks;
    this.store.setSteamMarks({
      wishlistIds: previous?.wishlistIds ?? [],
      cartIds,
      at: Date.now(),
    });
    return { appId, added: true, cartIds };
  }

  /** 购物车内容：优先登录态的 userdata，拿不到时退回解析购物车页面 */
  private async readCartIds(fallbackHtml?: string): Promise<number[]> {
    try {
      const data = parseUserData(await this.http(buildUserDataUrl(Date.now())));
      if (data) return data.cartIds;
    } catch {
      // 未登录或网络异常：走页面解析
    }
    const html = fallbackHtml ?? (await this.http("https://store.steampowered.com/cart/"));
    return parseCartLineItems(html);
  }

  async loadDetails(appId: number): Promise<Deal | null> {
    const opts = { country: this.store.settings.country, language: this.store.settings.language };
    const body = await this.http(buildAppDetailsUrl(appId, opts));
    const deal = parseAppDetails(body, appId);
    if (!deal) return null;
    this.store.mergeDeals([deal]);
    this.store.scheduleSave();
    return deal;
  }

  watch(input: { appId: number; name: string; image?: string; targetPrice?: number }): WatchEntry {
    return this.store.addWatch({ appId: input.appId, name: input.name, image: input.image }, input.targetPrice);
  }

  updateWatch(appId: number, patch: Partial<WatchEntry>): WatchEntry | undefined {
    return this.store.updateWatch(appId, patch);
  }

  unwatch(appId: number): boolean {
    this.store.deleteQuote(appId);
    return this.store.removeWatch(appId);
  }

  updateSettings(patch: Partial<Settings>): Settings {
    return this.store.updateSettings(patch);
  }

  quotes(): Record<string, WatchQuote> {
    return this.store.state.watchQuotes;
  }

  hasFreshData(maxAgeMs: number): boolean {
    const last = this.store.state.lastRefreshAt;
    return Boolean(last && Date.now() - last < maxAgeMs);
  }
}

function compact<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Partial<T>;
}

export { MAX_WATCH_PRICE_CHECKS };
export type { HttpClient };
