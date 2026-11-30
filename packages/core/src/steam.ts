import { parseMoneyText, regionCurrency } from "./format";
import type { Deal, GameReview, LibraryGame, Platforms, ReviewPage, SearchHit, Settings, WishlistItem } from "./types";

const STORE = "https://store.steampowered.com";
const API = "https://api.steampowered.com";

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  "#39": "'",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  rsquo: "’",
  lsquo: "‘",
  ldquo: "“",
  rdquo: "”",
  middot: "·",
};

/** 非法码点（越界/代理区）不能交给 String.fromCodePoint，否则整页解析会被 RangeError 打断 */
function fromCodePoint(value: number): string {
  if (!Number.isFinite(value) || value < 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return "\uFFFD";
  return String.fromCodePoint(value);
}

export function decodeEntities(input: string): string {
  return input
    .replace(/&#(\d+);/g, (_m, code: string) => fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, code: string) => fromCodePoint(parseInt(code, 16)))
    .replace(/&([a-zA-Z#0-9]+);/g, (m, name: string) => ENTITIES[name] ?? m);
}

export function stripTags(input: string): string {
  return decodeEntities(input.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

function firstGroup(source: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(source);
  return match ? match[1] : undefined;
}

function parsePlatforms(source: string): Platforms {
  return {
    windows: /platform_img win\b/.test(source),
    mac: /platform_img mac\b/.test(source),
    linux: /platform_img linux\b/.test(source),
  };
}

/**
 * 解析 https://store.steampowered.com/search/results/?specials=1&infinite=1 返回的 results_html。
 * Steam 未提供官方 JSON 折扣列表接口，这里解析稳定的服务端渲染片段。
 */
export function parseSearchResults(html: string, currency = "CNY", includeAll = false): Deal[] {
  if (!html) return [];
  const deals: Deal[] = [];
  const seen = new Set<number>();
  const blocks = html.split('data-ds-appid="').slice(1);

  for (const block of blocks) {
    const appIdRaw = /^(\d+)/.exec(block)?.[1];
    if (!appIdRaw) continue;
    const appId = Number(appIdRaw);
    if (seen.has(appId)) continue;

    const name = stripTags(firstGroup(block, /<span class="title">([\s\S]*?)<\/span>/) ?? "");
    if (!name) continue;

    const discountPercent = Number(firstGroup(block, /data-discount="(-?\d+)"/) ?? 0);
    if (!Number.isFinite(discountPercent)) continue;
    if (!includeAll && discountPercent <= 0) continue;

    const finalCents = Number(firstGroup(block, /data-price-final="(\d+)"/) ?? NaN);
    const originalText = firstGroup(block, /discount_original_price[^"]*">([^<]*)</);
    let finalText = firstGroup(block, /discount_final_price[^"]*">([^<]*)</);
    const finalPriceRaw = Number.isFinite(finalCents) ? finalCents : undefined;
    let finalPrice = finalPriceRaw;
    // 优先用页面上的原价文本：整数折扣是四舍五入过的，反推会差几毛，100% 折扣还会除零
    let originalPrice = parseMoneyText(originalText ? decodeEntities(originalText) : undefined);
    if (originalPrice == null && finalPriceRaw != null && discountPercent > 0 && discountPercent < 100) {
      originalPrice = Math.round(finalPriceRaw / (1 - discountPercent / 100));
    }

    // 非打折行：从 .search_price 文本解析价格（如 ¥ 76.00 / Free To Play）
    if (discountPercent <= 0 && !finalText) {
      const rawPrice = firstGroup(block, /search_price[^>]*>([^<]*)</);
      if (rawPrice) {
        const text = decodeEntities(rawPrice).trim();
        if (/免费|free to play/i.test(text)) {
          finalText = text;
          finalPrice = 0;
        } else {
          const cents = parseMoneyText(text);
          if (cents != null) {
            finalPrice = cents;
            finalText = text;
          }
        }
      }
    }

    const tooltip = decodeEntities(firstGroup(block, /data-tooltip-html="([^"]*)"/) ?? "");
    const reviewSummary = tooltip ? stripTags(tooltip.split(/<br\s*\/?>/i)[0] ?? "") : undefined;
    const reviewPercent = tooltip ? Number(firstGroup(tooltip, /(\d+)\s*%/) ?? NaN) : NaN;

    seen.add(appId);
    deals.push({
      appId,
      name,
      image: firstGroup(block, /<div class="search_capsule">\s*<img src="([^"]+)"/),
      discountPercent: discountPercent > 0 ? discountPercent : 0,
      originalPrice,
      finalPrice,
      originalPriceText: originalText ? decodeEntities(originalText).trim() : undefined,
      finalPriceText: finalText ? decodeEntities(finalText).trim() : undefined,
      currency,
      platforms: parsePlatforms(block),
      tagIds: (firstGroup(block, /data-ds-tagids="\[([^\]]*)\]"/) ?? "")
        .split(",")
        .map((item) => Number(item))
        .filter((item) => Number.isFinite(item) && item > 0),
      releaseDate: stripTags(firstGroup(block, /search_released[^"]*">([\s\S]*?)<\/div>/) ?? "") || undefined,
      reviewSummary: reviewSummary || undefined,
      reviewPercent: Number.isFinite(reviewPercent) ? reviewPercent : undefined,
      storeUrl: `${STORE}/app/${appId}`,
    });
  }

  return deals;
}

/** 解析 search/results 的 JSON 包装（infinite=1 时返回 { results_html }） */
export function parseSearchPayload(body: string, currency = "CNY"): Deal[] {
  try {
    const json = JSON.parse(body) as { results_html?: string };
    return parseSearchResults(json.results_html ?? "", currency, false);
  } catch {
    return parseSearchResults(body, currency, false);
  }
}

/** 同 parseSearchPayload，但包含非打折游戏（全部游戏目录） */
export function parseSearchPayloadAll(body: string, currency = "CNY"): Deal[] {
  try {
    const json = JSON.parse(body) as { results_html?: string };
    return parseSearchResults(json.results_html ?? "", currency, true);
  } catch {
    return parseSearchResults(body, currency, true);
  }
}

/** 解析首页特惠 / 每日特惠接口，补充折扣截止时间等信息 */
export function parseFeaturedSpecials(payload: unknown): Deal[] {
  if (!payload || typeof payload !== "object") return [];
  const deals = new Map<number, Deal>();
  const push = (item: Record<string, unknown>) => {
    const appId = Number(item.id);
    if (!Number.isFinite(appId) || appId <= 0) return;
    const discountPercent = Number(item.discount_percent ?? 0);
    if (!discountPercent) return;
    const expiration = Number(item.discount_expiration ?? 0);
    const deal: Deal = {
      appId,
      name: String(item.name ?? ""),
      image: (item.header_image as string) ?? (item.large_capsule_image as string) ?? undefined,
      discountPercent,
      originalPrice: Number.isFinite(Number(item.original_price)) ? Number(item.original_price) : undefined,
      finalPrice: Number.isFinite(Number(item.final_price)) ? Number(item.final_price) : undefined,
      currency: (item.currency as string) ?? undefined,
      platforms: {
        windows: Boolean(item.windows_available ?? true),
        mac: Boolean(item.mac_available ?? false),
        linux: Boolean(item.linux_available ?? false),
      },
      discountEndsAt: expiration > 0 ? expiration * 1000 : undefined,
      storeUrl: `${STORE}/app/${appId}`,
    };
    deals.set(appId, deal);
  };

  for (const value of Object.values(payload as Record<string, unknown>)) {
    const section = value as { items?: Array<Record<string, unknown>> } | undefined;
    if (!section?.items) continue;
    for (const item of section.items) push(item);
  }
  return [...deals.values()];
}

/** 解析 appdetails（单个 appid），用于关注列表的价格刷新与详情补充 */
export function parseAppDetails(body: string, appId: number): Deal | null {
  let json: Record<string, { success?: boolean; data?: unknown }>;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  const entry = json?.[String(appId)];
  if (!entry?.success || !entry.data || Array.isArray(entry.data)) return null;
  const data = entry.data as Record<string, any>;
  const price = data.price_overview as Record<string, any> | undefined;
  const storeUrl = `${STORE}/app/${appId}`;
  return {
    appId,
    name: String(data.name ?? `App ${appId}`),
    image: data.header_image as string | undefined,
    discountPercent: Number(price?.discount_percent ?? 0),
    originalPrice: price ? Number(price.initial) : undefined,
    finalPrice: price ? Number(price.final) : undefined,
    originalPriceText: price?.initial_formatted as string | undefined,
    finalPriceText: price?.final_formatted as string | undefined,
    currency: price?.currency as string | undefined,
    platforms: {
      windows: Boolean(data.platforms?.windows),
      mac: Boolean(data.platforms?.mac),
      linux: Boolean(data.platforms?.linux),
    },
    releaseDate: data.release_date?.date as string | undefined,
    description: data.short_description as string | undefined,
    developers: data.developers as string[] | undefined,
    storeUrl,
  };
}

/** 解析 storesearch，用于「全站搜索」 */
export function parseStoreSearch(payload: unknown): SearchHit[] {
  const items = (payload as { items?: Array<Record<string, any>> })?.items ?? [];
  const hits: SearchHit[] = [];
  for (const item of items) {
    if (item.type && item.type !== "app") continue;
    const appId = Number(item.id);
    if (!Number.isFinite(appId)) continue;
    const price = item.price as { initial?: number; final?: number; currency?: string } | undefined;
    const initial = Number(price?.initial ?? NaN);
    const final = Number(price?.final ?? NaN);
    const discountPercent = initial > 0 && final >= 0 ? Math.round(((initial - final) / initial) * 100) : 0;
    hits.push({
      appId,
      name: decodeEntities(String(item.name ?? "")),
      image: item.tiny_image as string | undefined,
      price: Number.isFinite(final) ? final : undefined,
      originalPrice: Number.isFinite(initial) ? initial : undefined,
      discountPercent: Math.max(0, discountPercent),
      currency: price?.currency,
      platforms: {
        windows: Boolean(item.platforms?.windows),
        mac: Boolean(item.platforms?.mac),
        linux: Boolean(item.platforms?.linux),
      },
      storeUrl: `${STORE}/app/${appId}`,
      // metascore 是 Metacritic 评分，不是 Steam 好评率，不能混用
      reviewPercent: undefined,
    });
  }
  return hits;
}

export interface DealQueryOptions {
  country: string;
  language: string;
}

export function buildDealsUrl(opts: DealQueryOptions, page: number, pageSize = 100): string {
  const params = new URLSearchParams({
    query: "",
    start: String(page * pageSize),
    count: String(pageSize),
    specials: "1",
    infinite: "1",
    sort_by: "Reviews_DESC",
    cc: opts.country,
    l: opts.language,
    infinite_scroll: "1",
  });
  return `${STORE}/search/results/?${params.toString()}`;
}

export function buildFeaturedUrl(opts: DealQueryOptions): string {
  const params = new URLSearchParams({ cc: opts.country, l: opts.language });
  return `${STORE}/api/featuredcategories?${params.toString()}`;
}

export function buildAppDetailsUrl(appId: number, opts: DealQueryOptions): string {
  const params = new URLSearchParams({ appids: String(appId), cc: opts.country, l: opts.language });
  return `${STORE}/api/appdetails?${params.toString()}`;
}

export function buildStoreSearchUrl(term: string, opts: DealQueryOptions): string {
  const params = new URLSearchParams({ term, cc: opts.country, l: opts.language });
  return `${STORE}/api/storesearch/?${params.toString()}`;
}

export function wishlistApiUrl(steamId: string): string {
  return `${API}/IWishlistService/GetWishlist/v1/?steamid=${encodeURIComponent(steamId)}`;
}

export function settingsCurrency(settings: Settings): string {
  return regionCurrency(settings.country);
}

/* ---------- 评测详情（社区页面，按官方「最有帮助」排序） ---------- */

const COMMUNITY = "https://steamcommunity.com";

const MONTHS: Record<string, number> = {
  january: 0,
  february: 1,
  march: 2,
  april: 3,
  may: 4,
  june: 5,
  july: 6,
  august: 7,
  september: 8,
  october: 9,
  november: 10,
  december: 11,
};

export function buildReviewsUrl(appId: number, language?: string): string {
  const params = new URLSearchParams({ browsefilter: "toprated", l: "english", snr: "1_5_100010_" });
  // language 为 undefined / "all" 时不带 filterLanguage，Steam 会返回全部语言
  if (language && language !== "all") params.set("filterLanguage", language);
  return `${COMMUNITY}/app/${appId}/reviews/?${params.toString()}`;
}

export function buildReviewsMoreUrl(appId: number, next: Record<string, string>): string {
  return `${COMMUNITY}/app/${appId}/homecontent/?${new URLSearchParams(next).toString()}`;
}

/** 评测时长："13,084.9 hrs on record" 的逗号是千分位，直接当小数点会解析成 NaN */
function parsePlaytimeHours(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const value = Number(raw.replace(/,/g, ""));
  return Number.isFinite(value) ? value : undefined;
}

function numberFrom(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Number(value.replace(/[^\d]/g, ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

/** "19 January, 2023" -> 时间戳 */
export function parsePostedDate(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const match = /(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})/.exec(value);
  if (!match) return undefined;
  const month = MONTHS[match[2]!.toLowerCase()];
  if (month == null) return undefined;
  return Date.UTC(Number(match[3]), month, Number(match[1]), 12);
}

/** 取从 contentStart 开始的那个 div 的完整内部 HTML（正确处理嵌套） */
function sliceDiv(html: string, contentStart: number): string {
  let depth = 1;
  const tag = /<\/?div\b[^>]*>/gi;
  tag.lastIndex = contentStart;
  let match: RegExpExecArray | null;
  while ((match = tag.exec(html))) {
    if (match[0].startsWith("</")) depth -= 1;
    else depth += 1;
    if (depth === 0) return html.slice(contentStart, match.index);
  }
  return html.slice(contentStart);
}

/** 评测正文：保留换行，去掉标签与实体 */
export function reviewTextFromHtml(raw: string): string {
  const withBreaks = raw.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n");
  return decodeEntities(withBreaks.replace(/<[^>]*>/g, " "))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** 解析社区评测页（第一页）或 homecontent 分页片段 */
export function parseReviewsHtml(html: string): ReviewPage {
  const reviews: GameReview[] = [];
  const blocks = html.split('class="apphub_Card ').slice(1);

  blocks.forEach((block, index) => {
    if (!block.includes("apphub_CardTextContent")) return;

    const url = /data-modal-content-url="https:\/\/steamcommunity\.com\/(profiles|id)\/([^/"?]+)\/recommended\/(\d+)\/"/.exec(block);
    const author = /apphub_CardContentAuthorName[^>]*>\s*<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block);
    const title = /<div class="title">([^<]+)<\/div>/.exec(block);
    const hours = /class="hours">([\d.,]+)\s*hrs on record/.exec(block);
    const date = /class="date_posted">\s*Posted:\s*([^<]+)<\/div>/.exec(block);
    const helpful = /([\d,]+)\s+people found this review helpful/.exec(block);
    const funny = /([\d,]+)\s+people found this review funny/.exec(block);
    const comments = /apphub_CardCommentCount[^>]*>\s*([\d,]+)\s*</.exec(block);

    const contentTag = 'apphub_CardTextContent">';
    const contentIndex = block.indexOf(contentTag);
    const rawText = contentIndex >= 0 ? sliceDiv(block, contentIndex + contentTag.length) : "";
    const postedText = date?.[1]?.trim();
    const postedAt = parsePostedDate(postedText);
    const profileKey = url ? `${url[1]}/${url[2]}` : `anon-${index}`;

    reviews.push({
      id: `${profileKey}:${postedAt ?? index}`,
      author: stripTags(author?.[2] ?? "Steam 用户"),
      profileUrl: author?.[1],
      votedUp: !/Not Recommended/i.test(title?.[1] ?? "Recommended"),
      text: reviewTextFromHtml(rawText.replace(/<div class="date_posted">[\s\S]*?<\/div>/, "")),
      postedAt,
      postedText,
      playtimeHours: parsePlaytimeHours(hours?.[1]),
      helpful: numberFrom(helpful?.[1]),
      funny: numberFrom(funny?.[1]),
      comments: numberFrom(comments?.[1]),
    });
  });

  // 下一页参数来自 Steam 自己的「更多内容」表单
  let next: Record<string, string> | undefined;
  const form = /<form[^>]*id="MoreContentForm\d+"[\s\S]*?<\/form>/.exec(html);
  if (form) {
    const params: Record<string, string> = {};
    for (const match of form[0].matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)) {
      params[match[1]!] = decodeEntities(match[2] ?? "");
    }
    if (params.userreviewscursor) next = params;
  }

  return { reviews, next, hasMore: Boolean(next) };
}

/* ---------- 全部游戏（含非打折）与 Steam 账号 ---------- */

/** 商店搜索结果：specials=0 表示不限打折（含非打折游戏）；free 时只看免费游戏 */
export function buildCatalogUrl(
  opts: DealQueryOptions,
  page: number,
  pageSize = 100,
  term = "",
  free = false,
): string {
  const params = new URLSearchParams({
    term: term.trim(),
    start: String(page * pageSize),
    count: String(pageSize),
    specials: "0",
    infinite: "1",
    sort_by: "Reviews_DESC",
    cc: opts.country,
    l: opts.language,
  });
  if (free) params.set("maxprice", "free");
  return `${STORE}/search/results/?${params.toString()}`;
}

export function buildProfileUrl(steamId: string): string {
  return `${COMMUNITY}/profiles/${encodeURIComponent(steamId)}?xml=1`;
}

export function buildGamesUrl(steamId: string): string {
  return `${COMMUNITY}/profiles/${encodeURIComponent(steamId)}/games?tab=all&xml=1`;
}

export function buildWishlistDataUrl(steamId: string, page: number): string {
  return `${STORE}/wishlist/profiles/${encodeURIComponent(steamId)}/wishlistdata/?p=${page}`;
}

export interface ParsedProfile {
  steamId: string;
  personaName: string;
  avatar: string;
  privacyState: number;
}

export function parseProfileXml(body: string): ParsedProfile | null {
  const steamId =
    firstGroup(body, /<steamID64>(\d+)<\/steamID64>/) ??
    firstGroup(body, /<steamID><!\[CDATA\[(\d+)\]\]><\/steamID>/) ??
    firstGroup(body, /<steamID>(\d+)<\/steamID>/);
  if (!steamId) return null;
  const persona = firstGroup(body, /<personaName><!\[CDATA\[([\s\S]*?)\]\]><\/personaName>/);
  const altName = firstGroup(body, /<steamID><!\[CDATA\[([\s\S]*?)\]\]><\/steamID>/);
  const custom = firstGroup(body, /<customURL><!\[CDATA\[([\s\S]*?)\]\]><\/customURL>/);
  const avatar = firstGroup(body, /<avatarFull><!\[CDATA\[([\s\S]*?)\]\]><\/avatarFull>/);
  const privacyRaw = firstGroup(body, /<privacyState>([\s\S]*?)<\/privacyState>/) ?? "3";
  const privacyMap: Record<string, number> = { public: 3, friendsonly: 2, private: 1, friends: 2 };
  const privacyNumber = Number(privacyRaw);
  const privacyState = Number.isFinite(privacyNumber) ? privacyNumber : privacyMap[privacyRaw.trim().toLowerCase()] ?? 3;
  const rawName = persona ?? (altName && !/^\d+$/.test(altName) ? altName : undefined) ?? custom;
  return {
    steamId,
    personaName: rawName ? decodeEntities(rawName) : steamId,
    avatar: avatar ?? "",
    privacyState,
  };
}

export function parseGamesXml(body: string): LibraryGame[] {
  const games: LibraryGame[] = [];
  const pattern = /<game>([\s\S]*?)<\/game>/g;
  for (const match of body.matchAll(pattern)) {
    const block = match[1] ?? "";
    const appId = Number(firstGroup(block, /<appID>(\d+)<\/appID>/));
    if (!Number.isFinite(appId)) continue;
    const name = firstGroup(block, /<name><!\[CDATA\[([\s\S]*?)\]\]><\/name>/);
    const logo = firstGroup(block, /<logo><!\[CDATA\[([\s\S]*?)\]\]><\/logo>/);
    const hours = Number(firstGroup(block, /<hoursOnRecord>([\d.]+)<\/hoursOnRecord>/) ?? "0");
    games.push({
      appId,
      name: name ? decodeEntities(name) : `App ${appId}`,
      logo: logo ?? "",
      hoursOnRecord: Number.isFinite(hours) ? hours : 0,
    });
  }
  return games;
}

export function parseWishlistData(body: string): WishlistItem[] {
  try {
    const parsed = JSON.parse(body) as {
      success?: number;
      wishlistData?: Record<string, { name?: string; capsule?: string }>;
      [key: string]: unknown;
    };
    const map: Record<string, { name?: string; capsule?: string }> =
      parsed.wishlistData ?? (parsed as unknown as Record<string, { name?: string; capsule?: string }>);
    const items: WishlistItem[] = [];
    for (const [key, value] of Object.entries(map)) {
      if (!value || typeof value !== "object") continue;
      const appId = Number(key);
      if (!Number.isFinite(appId)) continue;
      items.push({
        appId,
        name: value.name ?? `App ${appId}`,
        capsule: value.capsule ?? "",
      });
    }
    return items.sort((a, b) => a.appId - b.appId);
  } catch {
    return [];
  }
}

/** 从商店购物车页面（登录态 HTML）提取 line_items 里的 appid */
export function parseCartLineItems(body: string): number[] {
  try {
    const key = '"line_items":[';
    const start = body.indexOf(key);
    if (start < 0) return [];
    const open = start + key.length - 1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = open; i < body.length; i += 1) {
      const char = body[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === "[") depth += 1;
      else if (char === "]") {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end < 0) return [];
    const parsed = JSON.parse(body.slice(open, end)) as Array<{ appid?: number; id?: number }>;
    return parsed
      .map((item) => Number(item?.appid ?? item?.id ?? 0))
      .filter((id) => Number.isFinite(id) && id > 0);
  } catch {
    return [];
  }
}

/**
 * 登录态下的账号概览（购物车、愿望单都在这里）。
 * 新版的 /cart/ 页面是 React 渲染，HTML 里不再有 g_rgCart，这个接口才是可靠来源。
 */
export function buildUserDataUrl(cacheBust?: number): string {
  // 该接口带 max-age=3600，加购后必须绕开缓存才读得到新购物车
  return cacheBust === undefined ? `${STORE}/dynamicstore/userdata/` : `${STORE}/dynamicstore/userdata/?_=${cacheBust}`;
}

/** 解析 dynamicstore/userdata 里的购物车与愿望单 appid；未登录时返回 null */
export function parseUserData(body: string): { cartIds: number[]; wishlistIds: number[] } | null {
  try {
    const data = JSON.parse(body) as { rgAppsInCart?: unknown; rgWishlist?: unknown };
    if (!data || typeof data !== "object") return null;
    if (!Array.isArray(data.rgAppsInCart) && !Array.isArray(data.rgWishlist)) return null;
    const toIds = (value: unknown): number[] => {
      if (!Array.isArray(value)) return [];
      const ids = value.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0);
      // rgAppsInCart 偶尔同一个 appId 出现多次（不同 package），这里去重
      return [...new Set(ids)];
    };
    return { cartIds: toIds(data.rgAppsInCart), wishlistIds: toIds(data.rgWishlist) };
  } catch {
    return null;
  }
}

/** 商店应用页地址。故意不带 cc：加购必须用账号所在区域对应的 package，和网页上点「添加至购物车」一致 */
export function buildStoreAppUrl(appId: number): string {
  return `${STORE}/app/${appId}/`;
}

export interface AddToCartForm {
  /** 该区域对应的 packageid */
  subid: string;
  sessionid: string;
  snr: string;
  originatingSnr: string;
}

/** 从商店应用页里摘出「添加至购物车」表单的隐藏字段；没有这个表单说明不能直接加购 */
export function parseAddToCartForm(html: string): AddToCartForm | null {
  const form = html.match(/<form[^>]*name="add_to_cart_\d+"[^>]*>([\s\S]*?)<\/form>/i);
  if (!form) return null;
  const body = form[1];
  const read = (name: string): string => {
    const after = body.match(new RegExp(`name="${name}"[^>]*value="([^"]*)"`, "i"));
    if (after) return after[1];
    const before = body.match(new RegExp(`value="([^"]*)"[^>]*name="${name}"`, "i"));
    return before ? before[1] : "";
  };
  const subid = read("subid");
  const sessionid = read("sessionid");
  if (!subid || !sessionid) return null;
  return { subid, sessionid, snr: read("snr"), originatingSnr: read("originating_snr") };
}

/** 应用页没给出加购表单时，翻译成用户能看懂的原因 */
export function explainCartUnavailable(html: string): string {
  if (/id="login_form"|Please sign in|请先登录/i.test(html)) {
    return "Steam 登录状态已失效，请到「账号」页重新登录后再试";
  }
  if (/already own|已在您的库中|已经拥有/i.test(html)) {
    return "你已经拥有这款游戏，无需加入购物车";
  }
  if (/free to play|免费开玩|免费游玩/i.test(html)) {
    return "这是免费开玩的游戏，无需加入购物车";
  }
  if (/not available in your (country|region)|当前地区不可用|不在您所在地区/i.test(html)) {
    return "该游戏在当前区域不可购买";
  }
  return "没有找到可加入购物车的版本，可能已拥有、已下架或当前区域不可购买";
}

/** Steam OpenID 登录地址（桌面端主进程使用） */
export function buildOpenIdAuthUrl(realm: string, returnTo: string): string {
  const params = new URLSearchParams({
    "openid.ns": "http://specs.openid.net/auth/2.0",
    "openid.mode": "checkid_setup",
    "openid.return_to": returnTo,
    "openid.realm": realm,
    "openid.identity": "http://specs.openid.net/auth/2.0/identifier_select",
    "openid.claimed_id": "http://specs.openid.net/auth/2.0/identifier_select",
  });
  return `${COMMUNITY}/openid/login?${params.toString()}`;
}
