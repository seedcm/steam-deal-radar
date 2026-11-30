import { formatMoney, regionCurrency, sanitizeSettings } from "./format";
import type {
  AppNotification,
  Deal,
  Meta,
  NotifyKind,
  Settings,
  Snapshot,
  SteamAccount,
  SteamMarks,
  StorageAdapter,
  WatchEntry,
  PricePoint,
  WatchQuote,
} from "./types";

export const STATE_VERSION = 1;
export const STATE_FILE = "radar-state.json";

export const DEFAULT_SETTINGS: Settings = {
  country: "cn",
  language: "schinese",
  refreshMinutes: 60,
  fetchPages: 3,
  minDiscount: 0,
  sort: "discount",
  sortDirection: "desc",
  notifyEnabled: true,
  notifyMinDiscount: 25,
  notifyNewLow: true,
  quietHours: { enabled: false, start: 23, end: 8 },
  onlyPlatform: "all",
  theme: "dark",
  closeToTray: true,
  autoLaunch: false,
  autoUpdateApp: true,
  translationProvider: "builtin",
  translationEndpoint: "",
  translationApiKey: "",
  translationModel: "",
  translationTarget: "zh-CN",
  uiScale: 0,
  allowInsecureCert: false,
  proxyMode: "system",
  proxyRules: "",
  homeCurrency: "CNY",
};

export interface PersistedState {
  version: number;
  settings: Settings;
  steamAccount: SteamAccount | null;
  steamMarks: SteamMarks | null;
  watchlist: WatchEntry[];
  deals: Deal[];
  watchQuotes: Record<string, WatchQuote>;
  lowest: Record<string, number>;
  /** 货币 -> (appId -> 史低)，切换区域时据此还原 lowest，避免跨币种比较 */
  lowestByCurrency: Record<string, Record<string, number>>;
  history: Record<string, PricePoint[]>;
  lastRefreshAt: number | null;
  lastRefreshError: string | null;
}

export function createEmptyState(): PersistedState {
  return {
    version: STATE_VERSION,
    settings: { ...DEFAULT_SETTINGS, quietHours: { ...DEFAULT_SETTINGS.quietHours } },
    steamAccount: null,
    steamMarks: null,
    watchlist: [],
    deals: [],
    watchQuotes: {},
    lowest: {},
    lowestByCurrency: {},
    history: {},
    lastRefreshAt: null,
    lastRefreshError: null,
  };
}

/** 内存状态 + 原子落盘。桌面端用文件，鸿蒙端用 preferences。 */
export class RadarStore {
  state: PersistedState = createEmptyState();
  private adapter: StorageAdapter;
  private now: () => number;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private saveChain: Promise<void> = Promise.resolve();

  constructor(adapter: StorageAdapter, now: () => number = Date.now) {
    this.adapter = adapter;
    this.now = now;
  }

  async load(): Promise<void> {
    const raw = await this.adapter.read();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      this.state = normalizeState(parsed);
    } catch (error) {
      console.error("[radar] 状态文件损坏，已重置缓存", error);
      this.state = createEmptyState();
    }
  }

  get settings(): Settings {
    return this.state.settings;
  }

  get deals(): Deal[] {
    return this.state.deals;
  }

  get steamAccount(): SteamAccount | null {
    return this.state.steamAccount;
  }

  setSteamAccount(account: SteamAccount | null): void {
    this.state = { ...this.state, steamAccount: account };
    this.scheduleSave(50);
  }

  get steamMarks(): SteamMarks | null {
    return this.state.steamMarks;
  }

  setSteamMarks(marks: SteamMarks | null): void {
    this.state = { ...this.state, steamMarks: marks };
    this.scheduleSave(50);
  }

  get watchlist(): WatchEntry[] {
    return this.state.watchlist;
  }

  /** 防抖保存，避免高频写入 */
  scheduleSave(delay = 400): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flush().catch((error) => console.error("[radar] 保存失败", error));
    }, delay);
  }

  /** 落盘失败会 reject，调用方需要显式处理（避免“刷新成功但数据没写进去”） */
  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const payload = JSON.stringify(this.state);
    this.saveChain = this.saveChain
      .catch(() => undefined)
      .then(() => this.adapter.write(payload))
      .catch((error) => {
        console.error("[radar] 保存失败", error);
        throw error;
      });
    return this.saveChain;
  }

  updateSettings(patch: Partial<Settings>): Settings {
    const previousCountry = this.state.settings.country;
    this.state.settings = sanitizeSettings(patch, this.state.settings);
    if (this.state.settings.country !== previousCountry) {
      // 史低始终按当前区域货币呈现：切区时换成对应币种的记录
      const currency = regionCurrency(this.state.settings.country);
      this.state.lowest = { ...(this.state.lowestByCurrency[currency] ?? {}) };
    }
    this.scheduleSave();
    return this.state.settings;
  }

  isWatched(appId: number): boolean {
    return this.state.watchlist.some((item) => item.appId === appId);
  }

  addWatch(deal: Pick<Deal, "appId" | "name" | "image">, targetPrice?: number): WatchEntry {
    const existing = this.state.watchlist.find((item) => item.appId === deal.appId);
    if (existing) return existing;
    const entry: WatchEntry = {
      appId: deal.appId,
      name: deal.name,
      addedAt: this.now(),
      targetPrice,
      notifyAny: true,
      image: deal.image,
    };
    this.state.watchlist.unshift(entry);
    this.scheduleSave();
    return entry;
  }

  updateWatch(appId: number, patch: Partial<WatchEntry>): WatchEntry | undefined {
    const entry = this.state.watchlist.find((item) => item.appId === appId);
    if (!entry) return undefined;
    Object.assign(entry, patch, { appId: entry.appId });
    this.scheduleSave();
    return entry;
  }

  removeWatch(appId: number): boolean {
    const before = this.state.watchlist.length;
    this.state.watchlist = this.state.watchlist.filter((item) => item.appId !== appId);
    const removed = this.state.watchlist.length !== before;
    if (removed) this.scheduleSave();
    return removed;
  }

  mergeDeals(incoming: Deal[]): Deal[] {
    const byId = new Map<number, Deal>();
    for (const deal of this.state.deals) byId.set(deal.appId, deal);
    for (const deal of incoming) {
      const previous = byId.get(deal.appId);
      byId.set(deal.appId, previous ? { ...previous, ...stripUndefined(deal) } : deal);
    }
    this.state.deals = [...byId.values()];
    return this.state.deals;
  }

  setDeals(deals: Deal[]): void {
    this.state.deals = deals;
  }

  setQuote(quote: WatchQuote): void {
    this.state.watchQuotes[String(quote.appId)] = quote;
  }

  deleteQuote(appId: number): void {
    delete this.state.watchQuotes[String(appId)];
  }

  recordPrice(appId: number, price: number, discount: number, currency = regionCurrency(this.state.settings.country)): void {
    // 0 元是合法价格（限免/免费），只有缺失或负数才视为无效
    if (!Number.isFinite(price) || price < 0) return;
    const key = String(appId);
    const code = (currency || regionCurrency(this.state.settings.country)).toUpperCase();
    const bucket = (this.state.lowestByCurrency[code] ??= {});
    if (bucket[key] == null || price < bucket[key]) bucket[key] = price;
    if (code === regionCurrency(this.state.settings.country)) {
      const previousLow = this.state.lowest[key];
      if (previousLow == null || price < previousLow) this.state.lowest[key] = price;
    }
    const history = this.state.history[key] ?? [];
    const last = history[history.length - 1];
    const samePoint = Boolean(last) && last.price === price && (last.currency ?? code) === code;
    if (!samePoint || this.now() - last.at > 6 * 3_600_000) {
      history.push({ at: this.now(), price, discount, currency: code });
      // 关注的游戏保留更长的走势（详情页会看），其余只留最近 30 个点，
      // 否则几百个游戏累积下来，快照会膨胀到几 MB，每次事件都要整体序列化。
      const limit = this.isWatched(appId) ? 90 : 30;
      if (history.length > limit) history.splice(0, history.length - limit);
      this.state.history[key] = history;
    }
  }

  /**
   * 只保留当前折扣列表与关注项的价格历史/史低。
   * 不清理的话，随着时间每个出现过的游戏都会留下最多 90 个价格点，
   * 状态文件会涨到几 MB，每次防抖保存都要重新 stringify 一遍。
   */
  prunePriceHistory(keep: ReadonlySet<number>): void {
    let changed = false;
    const keepKey = (key: string) => keep.has(Number(key));
    for (const key of Object.keys(this.state.history)) {
      if (!keepKey(key)) {
        delete this.state.history[key];
        changed = true;
      }
    }
    for (const key of Object.keys(this.state.lowest)) {
      if (!keepKey(key)) {
        delete this.state.lowest[key];
        changed = true;
      }
    }
    for (const bucket of Object.values(this.state.lowestByCurrency)) {
      for (const key of Object.keys(bucket)) {
        if (!keepKey(key)) {
          delete bucket[key];
          changed = true;
        }
      }
    }
    if (changed) this.scheduleSave();
  }

  snapshot(meta: Partial<Meta> = {}): Snapshot {
    return {
      steamAccount: this.state.steamAccount,
      steamMarks: this.state.steamMarks,
      deals: this.state.deals,
      watchlist: this.state.watchlist,
      watchQuotes: this.state.watchQuotes,
      settings: this.state.settings,
      lowest: this.state.lowest,
      lowestByCurrency: this.state.lowestByCurrency,
      history: this.state.history,
      meta: {
        lastRefreshAt: this.state.lastRefreshAt,
        lastRefreshError: this.state.lastRefreshError,
        source: this.state.deals.length ? "cache" : "empty",
        dealCount: this.state.deals.length,
        appVersion: "",
        platform: "web",
        nextRefreshAt: null,
        refreshing: false,
        ...meta,
      },
    };
  }

  exportState(): string {
    // 导出备份不包含翻译 API Key，避免把密钥写进文件/剪贴板
    return JSON.stringify(
      { ...this.state, settings: { ...this.state.settings, translationApiKey: "" }, exportedAt: this.now() },
      null,
      2,
    );
  }

  async importState(json: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      throw new Error("不是有效的 JSON 文件");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("文件格式不正确");
    const record = parsed as Partial<PersistedState>;
    const knownKeys = ["watchlist", "deals", "settings", "history", "lowest", "watchQuotes"];
    if (!knownKeys.some((key) => key in (record as Record<string, unknown>))) {
      throw new Error("不是 Steam 折扣雷达的备份文件");
    }
    for (const key of ["watchlist", "deals"] as const) {
      if (record[key] != null && !Array.isArray(record[key])) throw new Error(`备份内容不完整：${key} 格式错误`);
    }
    this.state = normalizeState(record);
    this.state.lastRefreshError = null;
    await this.flush();
  }
}

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isAppId = (value: unknown): value is number => isFiniteNumber(value) && value > 0 && Number.isInteger(value);

/** 逐字段校验，避免“JSON 能解析但字段非法”把后续刷新/渲染搞崩 */
function sanitizeWatchlist(input: unknown): WatchEntry[] {
  if (!Array.isArray(input)) return [];
  const out: WatchEntry[] = [];
  const seen = new Set<number>();
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const entry = item as WatchEntry;
    if (!isAppId(entry.appId) || typeof entry.name !== "string" || seen.has(entry.appId)) continue;
    seen.add(entry.appId);
    out.push({
      ...entry,
      name: entry.name.trim() || `App ${entry.appId}`,
      notifyAny: Boolean(entry.notifyAny),
      targetPrice: isFiniteNumber(entry.targetPrice) ? entry.targetPrice : entry.targetPrice === null ? null : undefined,
      note: typeof entry.note === "string" ? entry.note : undefined,
    });
  }
  return out;
}

function sanitizeDeals(input: unknown): Deal[] {
  if (!Array.isArray(input)) return [];
  const out: Deal[] = [];
  const seen = new Set<number>();
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const deal = item as Deal;
    if (!isAppId(deal.appId) || typeof deal.name !== "string" || seen.has(deal.appId)) continue;
    const platforms = (deal.platforms ?? {}) as Deal["platforms"];
    if (typeof platforms !== "object") continue;
    seen.add(deal.appId);
    out.push({
      ...deal,
      discountPercent: isFiniteNumber(deal.discountPercent) ? deal.discountPercent : 0,
      finalPrice: isFiniteNumber(deal.finalPrice) ? deal.finalPrice : undefined,
      originalPrice: isFiniteNumber(deal.originalPrice) ? deal.originalPrice : undefined,
      reviewPercent: isFiniteNumber(deal.reviewPercent) ? deal.reviewPercent : undefined,
      platforms: { windows: Boolean(platforms.windows), mac: Boolean(platforms.mac), linux: Boolean(platforms.linux) },
      tagIds: Array.isArray(deal.tagIds) ? deal.tagIds.filter(isFiniteNumber) : undefined,
    });
  }
  return out;
}

function sanitizeQuotes(input: unknown): Record<string, WatchQuote> {
  const out: Record<string, WatchQuote> = {};
  if (!input || typeof input !== "object") return out;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const quote = value as WatchQuote;
    if (!isAppId(quote.appId) || !isFiniteNumber(quote.price)) continue;
    out[key] = { ...quote, price: Math.max(0, quote.price), discount: isFiniteNumber(quote.discount) ? quote.discount : 0, at: isFiniteNumber(quote.at) ? quote.at : 0 };
  }
  return out;
}

function sanitizeLowest(input: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!input || typeof input !== "object") return out;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (isFiniteNumber(value) && value >= 0) out[key] = value;
  }
  return out;
}

function sanitizeLowestByCurrency(input: unknown): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  if (!input || typeof input !== "object") return out;
  for (const [currency, bucket] of Object.entries(input as Record<string, unknown>)) {
    if (!bucket || typeof bucket !== "object") continue;
    const clean = sanitizeLowest(bucket);
    if (Object.keys(clean).length) out[currency.toUpperCase()] = clean;
  }
  return out;
}

function sanitizeHistory(input: unknown): Record<string, PricePoint[]> {
  const out: Record<string, PricePoint[]> = {};
  if (!input || typeof input !== "object") return out;
  for (const [key, points] of Object.entries(input as Record<string, unknown>)) {
    if (!Array.isArray(points)) continue;
    const clean = points
      .filter((point): point is PricePoint => Boolean(point) && typeof point === "object" && isFiniteNumber((point as PricePoint).at) && isFiniteNumber((point as PricePoint).price))
      .map((point) => ({
        at: point.at,
        price: point.price,
        discount: isFiniteNumber(point.discount) ? point.discount : 0,
        currency: typeof point.currency === "string" ? point.currency.toUpperCase() : undefined,
      }))
      .slice(-90);
    if (clean.length) out[key] = clean;
  }
  return out;
}

function normalizeState(parsed: Partial<PersistedState>): PersistedState {
  const base = createEmptyState();
  const settings = sanitizeSettings({ ...base.settings, ...(parsed.settings ?? {}) }, base.settings);
  const state: PersistedState = {
    ...base,
    version: STATE_VERSION,
    settings,
    steamAccount: parsed.steamAccount && typeof parsed.steamAccount.steamId === "string" ? parsed.steamAccount : null,
    steamMarks:
      parsed.steamMarks && Array.isArray(parsed.steamMarks.wishlistIds)
        ? {
            wishlistIds: parsed.steamMarks.wishlistIds.filter(isFiniteNumber),
            cartIds: Array.isArray(parsed.steamMarks.cartIds) ? parsed.steamMarks.cartIds.filter(isFiniteNumber) : [],
            at: isFiniteNumber(parsed.steamMarks.at) ? parsed.steamMarks.at : 0,
          }
        : null,
    watchlist: sanitizeWatchlist(parsed.watchlist),
    deals: sanitizeDeals(parsed.deals),
    watchQuotes: sanitizeQuotes(parsed.watchQuotes),
    lowest: sanitizeLowest(parsed.lowest),
    lowestByCurrency: sanitizeLowestByCurrency(parsed.lowestByCurrency),
    history: sanitizeHistory(parsed.history),
    lastRefreshAt: isFiniteNumber(parsed.lastRefreshAt) ? parsed.lastRefreshAt : null,
    lastRefreshError: typeof parsed.lastRefreshError === "string" ? parsed.lastRefreshError : null,
  };
  // 老版本没有 lowestByCurrency：把当前 lowest 归到当前区域货币，避免切区后跨币种比较
  const currency = regionCurrency(settings.country);
  if (!state.lowestByCurrency[currency]) state.lowestByCurrency[currency] = { ...state.lowest };
  return state;
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) (out as Record<string, unknown>)[key] = item;
  }
  return out;
}

export function buildNotification(
  kind: NotifyKind,
  entry: WatchEntry,
  quote: WatchQuote,
  extra: { targetPrice?: number; previousLow?: number; currency: string },
): AppNotification {
  const priceText = quote.priceText ?? formatMoney(quote.price, extra.currency);
  const originalText = quote.originalPrice ? formatMoney(quote.originalPrice, extra.currency) : undefined;
  const off = quote.discount > 0 ? `−${quote.discount}%` : "";
  let title: string;
  let body: string;

  if (kind === "target") {
    title = `到价提醒 · ${entry.name}`;
    body = `现价 ${priceText}${off ? `（${off}）` : ""}，已经达到你设置的目标价 ${formatMoney(extra.targetPrice, extra.currency)}。`;
  } else if (kind === "newlow") {
    title = `新史低 · ${entry.name}`;
    body = `现价 ${priceText}${off ? `（${off}）` : ""}，低于此前记录的最低价格 ${formatMoney(extra.previousLow, extra.currency)}。`;
  } else if (kind === "digest") {
    title = `关注列表有 ${entry.name} 等游戏在打折`;
    body = `现价 ${priceText}${off ? `（${off}）` : ""}。`;
  } else {
    title = `折扣提醒 · ${entry.name}`;
    body = `现价 ${priceText}${off ? `（${off}）` : ""}${originalText ? `，原价 ${originalText}` : ""}。`;
  }

  return { kind, appId: entry.appId, title, body, storeUrl: quote.storeUrl, image: quote.image ?? entry.image };
}
