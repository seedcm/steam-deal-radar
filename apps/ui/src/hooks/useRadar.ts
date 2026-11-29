import { useCallback, useEffect, useRef, useState } from "react";
import type { AppInfo, Deal, Snapshot, UpdateStatus } from "@radar/core";
import { api } from "../lib/client";
import { isHarmony, onEvent } from "../lib/bridge";

export interface ToastItem {
  id: number;
  message: string;
  tone: "info" | "error" | "success";
}

type WatchEntry = Snapshot["watchlist"][number];

/**
 * 主进程每次事件都会把整份快照经 IPC 复制过来，对象身份全变；
 * 如果直接塞进 state，memo 的卡片会因为 deal 引用变化而全部重渲染。
 * 这里按 appId 复用上一次的对象，内容没变时连数组引用也保持不变。
 */
function sameDeal(a: Deal, b: Deal): boolean {
  return (
    a.appId === b.appId &&
    a.name === b.name &&
    a.image === b.image &&
    a.discountPercent === b.discountPercent &&
    a.finalPrice === b.finalPrice &&
    a.originalPrice === b.originalPrice &&
    a.finalPriceText === b.finalPriceText &&
    a.originalPriceText === b.originalPriceText &&
    a.currency === b.currency &&
    a.discountEndsAt === b.discountEndsAt &&
    a.reviewPercent === b.reviewPercent &&
    a.reviewSummary === b.reviewSummary &&
    a.releaseDate === b.releaseDate &&
    a.description === b.description &&
    a.storeUrl === b.storeUrl &&
    a.platforms?.windows === b.platforms?.windows &&
    a.platforms?.mac === b.platforms?.mac &&
    a.platforms?.linux === b.platforms?.linux &&
    (a.tagIds?.join(",") ?? "") === (b.tagIds?.join(",") ?? "") &&
    (a.tags?.join("\u0000") ?? "") === (b.tags?.join("\u0000") ?? "") &&
    (a.developers?.join("\u0000") ?? "") === (b.developers?.join("\u0000") ?? "")
  );
}

function sameWatch(a: WatchEntry, b: WatchEntry): boolean {
  return (
    a.appId === b.appId &&
    a.name === b.name &&
    a.image === b.image &&
    a.addedAt === b.addedAt &&
    a.targetPrice === b.targetPrice &&
    a.note === b.note &&
    a.notifyAny === b.notifyAny &&
    a.lastNotified?.at === b.lastNotified?.at &&
    a.lastNotified?.price === b.lastNotified?.price &&
    a.lastSeen?.at === b.lastSeen?.at &&
    a.lastSeen?.price === b.lastSeen?.price
  );
}

interface SnapshotCache {
  deals: Map<number, Deal>;
  watchlist: Map<number, WatchEntry>;
  dealsArray: Deal[];
  watchlistArray: WatchEntry[];
  previous: Snapshot | null;
}

function sameSettings(a: Snapshot["settings"] | undefined, b: Snapshot["settings"] | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    a.country === b.country &&
    a.language === b.language &&
    a.refreshMinutes === b.refreshMinutes &&
    a.fetchPages === b.fetchPages &&
    a.minDiscount === b.minDiscount &&
    a.sort === b.sort &&
    a.sortDirection === b.sortDirection &&
    a.notifyEnabled === b.notifyEnabled &&
    a.notifyMinDiscount === b.notifyMinDiscount &&
    a.notifyNewLow === b.notifyNewLow &&
    a.onlyPlatform === b.onlyPlatform &&
    a.theme === b.theme &&
    a.homeCurrency === b.homeCurrency &&
    a.uiScale === b.uiScale &&
    a.translationProvider === b.translationProvider &&
    a.translationTarget === b.translationTarget &&
    a.quietHours.enabled === b.quietHours.enabled &&
    a.quietHours.start === b.quietHours.start &&
    a.quietHours.end === b.quietHours.end
  );
}

function reuseArray<T>(
  next: readonly T[],
  previous: readonly T[],
  keyOf: (item: T) => number,
  cache: Map<number, T>,
  same: (a: T, b: T) => boolean,
): T[] {
  const out = next.map((item) => {
    const key = keyOf(item);
    const old = cache.get(key);
    const kept = old && same(old, item) ? old : item;
    cache.set(key, kept);
    return kept;
  });
  const unchanged = out.length === previous.length && out.every((item, index) => item === previous[index]);
  return unchanged ? (previous as T[]) : out;
}

function stabilizeSnapshot(next: Snapshot, cache: SnapshotCache): Snapshot {
  const deals = reuseArray(next.deals, cache.dealsArray, (deal) => deal.appId, cache.deals, sameDeal);
  cache.dealsArray = deals;
  const alive = new Set(next.deals.map((deal) => deal.appId));
  for (const key of cache.deals.keys()) if (!alive.has(key)) cache.deals.delete(key);

  const watchlist = reuseArray(next.watchlist, cache.watchlistArray, (entry) => entry.appId, cache.watchlist, sameWatch);
  cache.watchlistArray = watchlist;
  const watched = new Set(next.watchlist.map((entry) => entry.appId));
  for (const key of cache.watchlist.keys()) if (!watched.has(key)) cache.watchlist.delete(key);

  const previous = cache.previous;
  // 历史/史低/报价只在刷新后变化：其余事件（关注、设置）直接沿用旧对象，
  // 免得依赖它们的 useMemo（史低标记、走势）每次都重算。
  const dataUnchanged =
    Boolean(previous) &&
    previous!.meta.lastRefreshAt === next.meta.lastRefreshAt &&
    Object.keys(previous!.history).length === Object.keys(next.history).length;

  const stable: Snapshot = {
    ...next,
    deals,
    watchlist,
    settings: previous && sameSettings(previous.settings, next.settings) ? previous.settings : next.settings,
    history: dataUnchanged ? previous!.history : next.history,
    lowest: dataUnchanged ? previous!.lowest : next.lowest,
    lowestByCurrency: dataUnchanged ? previous!.lowestByCurrency : next.lowestByCurrency,
    watchQuotes: dataUnchanged ? previous!.watchQuotes : next.watchQuotes,
  };
  cache.previous = stable;
  return stable;
}

export type ToastFn = (message: string, tone?: ToastItem["tone"]) => void;

const TOAST_TTL = 4200;

export function useRadar() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const snapshotCache = useRef<SnapshotCache>({
    deals: new Map(),
    watchlist: new Map(),
    dealsArray: [],
    watchlistArray: [],
    previous: null,
  });
  const applySnapshot = useCallback((next: Snapshot | null) => {
    if (!next) {
      setSnapshot(null);
      return;
    }
    setSnapshot(stabilizeSnapshot(next, snapshotCache.current));
  }, []);
  const [booting, setBooting] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [update, setUpdate] = useState<UpdateStatus>({ phase: "idle" });
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  /** 最近一次 snapshot 事件的序号：宿主改完状态会自己推快照 */
  const snapshotSeq = useRef(0);

  const toast = useCallback<ToastFn>((message, tone = "info") => {
    const id = Date.now() + Math.random();
    setToasts((list) => [...list.slice(-3), { id, message, tone }]);
    setTimeout(() => setToasts((list) => list.filter((item) => item.id !== id)), TOAST_TTL);
  }, []);

  const sync = useCallback(async () => {
    const next = await api.snapshot();
    applySnapshot(next);
    return next;
  }, [applySnapshot]);

  const refresh = useCallback(
    async (manual = false) => {
      setRefreshing(true);
      try {
        const result = await api.refresh();
        const next = await api.snapshot();
        applySnapshot(next);
        if (!result.ok) {
          toast(result.error ?? "更新失败，先看看上次的数据吧", "error");
        } else if (manual) {
          const extra = result.newLowCount > 0 ? `，其中 ${result.newLowCount} 个刷新了史低` : "";
          toast(`已更新 ${result.dealCount} 个折扣${extra}`, "success");
        }
      } catch (error) {
        toast(error instanceof Error ? error.message : "更新失败", "error");
      } finally {
        setRefreshing(false);
      }
    },
    [applySnapshot, toast],
  );

  refreshRef.current = () => refresh(false);

  useEffect(() => {
    let alive = true;
    api
      .appInfo()
      .then((info) => alive && setAppInfo(info))
      .catch(() => {});

    api
      .snapshot()
      .then((next) => {
        if (!alive) return;
        applySnapshot(next);
        setBooting(false);
        const stale =
          !next.meta.lastRefreshAt || Date.now() - next.meta.lastRefreshAt > next.settings.refreshMinutes * 60_000;
        if (stale || next.meta.dealCount === 0) void refreshRef.current();
      })
      .catch((error) => {
        if (!alive) return;
        setBooting(false);
        toast(error instanceof Error ? error.message : "读取本地数据失败", "error");
      });

    const off = onEvent((event) => {
      if (event.type === "snapshot") {
        snapshotSeq.current += 1;
        applySnapshot(event.snapshot);
      }
      if (event.type === "refreshing") setRefreshing(event.value);
      if (event.type === "update") setUpdate(event.status);
      if (event.type === "toast") toast(event.message, event.tone);
      if (event.type === "notification") toast(`${event.notification.title} · ${event.notification.body}`, "info");
    });

    return () => {
      alive = false;
      off();
    };
  }, [applySnapshot, toast]);

  /** 变更类操作：宿主已经推了 snapshot 事件时就别再拉一次整份快照 */
  const mutate = useCallback(
    async <T>(action: () => Promise<T>): Promise<T> => {
      const before = snapshotSeq.current;
      const result = await action();
      if (snapshotSeq.current === before) await sync();
      return result;
    },
    [sync],
  );

  const toggleWatch = useCallback(
    async (deal: Pick<Deal, "appId" | "name" | "image">) => {
      const watched = snapshot?.watchlist.some((item) => item.appId === deal.appId);
      try {
        if (watched) {
          await mutate(() => api.unwatch(deal.appId));
          toast("已取消关注");
        } else {
          await mutate(() => api.watch({ appId: deal.appId, name: deal.name, image: deal.image }));
          toast("已加入关注，打折时会提醒你", "success");
        }
      } catch (error) {
        toast(error instanceof Error ? error.message : "操作失败", "error");
      }
    },
    [mutate, snapshot?.watchlist, toast],
  );

  const updateWatch = useCallback(
    async (appId: number, patch: Record<string, unknown>) => {
      try {
        await mutate(() => api.updateWatch(appId, patch as never));
      } catch (error) {
        toast(error instanceof Error ? error.message : "保存失败", "error");
      }
    },
    [mutate, toast],
  );

  const updateSettings = useCallback(
    async (patch: Parameters<typeof api.updateSettings>[0]) => {
      try {
        await mutate(() => api.updateSettings(patch));
      } catch (error) {
        toast(error instanceof Error ? error.message : "保存设置失败", "error");
      }
    },
    [mutate, toast],
  );

  const checkUpdate = useCallback(async () => {
    try {
      const status = await api.checkUpdate();
      setUpdate(status);
      if (status.phase === "none") toast("已是最新版本", "success");
      if (status.phase === "error") toast(status.message ?? "检查更新失败", "error");
      if (status.phase === "unsupported") toast(status.message ?? "当前平台不支持应用内更新", "info");
      return status;
    } catch (error) {
      toast(error instanceof Error ? error.message : "检查更新失败", "error");
      return { phase: "error" } satisfies UpdateStatus;
    }
  }, [toast]);

  const exportData = useCallback(async () => {
    try {
      if (isHarmony()) {
        const json = await api.exportData();
        await api.copyText(json);
        toast("当前平台暂不支持选择文件，备份已复制到剪贴板", "info");
        return;
      }
      const result = await api.saveExport();
      if (result.saved) toast(`备份已保存到 ${result.path}`, "success");
      else if (result.copied) toast("当前平台不支持选择文件，备份已复制到剪贴板", "info");
      else toast("已取消保存", "info");
    } catch (error) {
      toast(error instanceof Error ? error.message : "导出失败", "error");
    }
  }, [toast]);

  const importData = useCallback(
    async (json: string): Promise<boolean> => {
      try {
        // core 的 importState 会对非法 JSON / 非本应用备份 / watchlist 结构错误抛异常
        await api.importData(json);
        await sync();
        toast("数据已导入", "success");
        return true;
      } catch (error) {
        toast(error instanceof Error ? error.message : "导入失败，请确认这是本应用导出的备份", "error");
        return false;
      }
    },
    [sync, toast],
  );

  return {
    snapshot,
    booting,
    refreshing,
    toasts,
    update,
    appInfo,
    toast,
    refresh,
    toggleWatch,
    updateWatch,
    updateSettings,
    checkUpdate,
    exportData,
    importData,
    sync,
  };
}
