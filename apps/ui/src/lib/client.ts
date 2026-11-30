import type {
  AddToCartResult,
  AppInfo,
  Deal,
  LibraryGame,
  RadarMethod,
  RefreshResult,
  ReviewPage,
  SearchHit,
  TranslationResult,
  Settings,
  Snapshot,
  SteamAccount,
  SteamMarks,
  UpdateStatus,
  WatchEntry,
  WishlistItem,
} from "@radar/core";
import { invoke } from "./bridge";

export const api = {
  snapshot: () => invoke("snapshot") as Promise<Snapshot>,
  refresh: () => invoke("refresh") as Promise<RefreshResult>,
  watch: (input: { appId: number; name: string; image?: string; targetPrice?: number }) =>
    invoke("watch", input) as Promise<WatchEntry>,
  unwatch: (appId: number) => invoke("unwatch", { appId }) as Promise<boolean>,
  updateWatch: (appId: number, patch: Partial<WatchEntry>) =>
    invoke("updateWatch", { appId, patch }) as Promise<WatchEntry | null>,
  updateSettings: (patch: Partial<Settings>) => invoke("updateSettings", { patch }) as Promise<Settings>,
  search: (term: string) => invoke("search", { term }) as Promise<SearchHit[]>,
  details: (appId: number) => invoke("details", { appId }) as Promise<Deal | null>,
  // 鸿蒙等精简宿主可能没有中文名接口：属于可选增强，失败时按“没有数据”处理
  detailsZh: (appId: number) => invoke("detailsZh", { appId }).catch(() => null) as Promise<Deal | null>,
  steamMarks: (steamId?: string) => invoke("steamMarks", { steamId }) as Promise<SteamMarks | null>,
  addToCart: (appId: number) => invoke("addToCart", { appId }) as Promise<AddToCartResult>,
  reviews: (appId: number, next?: Record<string, string>, language?: string) =>
    invoke("reviews", { appId, next, language }) as Promise<ReviewPage>,
  translate: (text: string, target = "zh-CN") => invoke("translate", { text, target }) as Promise<TranslationResult>,
  openStore: (appId: number) => invoke("openStore", { appId }) as Promise<void>,
  openExternal: (url: string) => invoke("openExternal", { url }) as Promise<void>,
  testNotification: () => invoke("testNotification") as Promise<void>,
  checkUpdate: () => invoke("checkUpdate") as Promise<UpdateStatus>,
  installUpdate: () => invoke("installUpdate") as Promise<void>,
  exportData: () => invoke("exportData") as Promise<string>,
  catalog: (term = "", page = 0, options?: { free?: boolean; category?: number }) =>
    invoke("catalog", { term, page, ...options }) as Promise<Deal[]>,
  // 汇率同样属于可选增强；宿主没实现时退回“无汇率”，不要弹「未知方法」
  fxRates: () => invoke("fxRates").catch(() => null) as Promise<Record<string, number> | null>,
  steamLogin: () => invoke("steamLogin") as Promise<SteamAccount>,
  steamLogout: () => invoke("steamLogout") as Promise<void>,
  steamProfile: (steamId: string) => invoke("steamProfile", { steamId }) as Promise<SteamAccount>,
  steamLibrary: (steamId: string) => invoke("steamLibrary", { steamId }) as Promise<LibraryGame[]>,
  steamWishlist: (steamId: string) => invoke("steamWishlist", { steamId }) as Promise<WishlistItem[]>,
  saveExport: () =>
    invoke("saveExport") as Promise<{ saved: boolean; path?: string; copied?: boolean }>,
  copyText: (text: string) => invoke("copyText", { text }) as Promise<void>,
  importData: (json: string) => invoke("importData", { json }) as Promise<void>,
  quit: () => invoke("quit") as Promise<void>,
  appInfo: () => invoke("appInfo") as Promise<AppInfo>,
};

export type Api = typeof api;
export type { RadarMethod };
