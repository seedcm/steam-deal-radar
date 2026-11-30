import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  REGIONS,
  formatMoney,
  formatRelativeTime,
  pickDeals,
  regionCurrency,
  type Deal,
  type LibraryGame,
  type SearchHit,
  type WishlistItem,
} from "@radar/core";
import { AlertTriangle, Info, LayoutGrid, RefreshCw, Settings2, Sparkles, Star, Tag, User, WifiOff } from "lucide-react";
import { useRadar } from "./hooks/useRadar";
import { TopBar } from "./components/TopBar";
import { DealGrid } from "./components/DealGrid";
import { WatchList, dealFromQuote } from "./components/WatchList";
import { CatalogView } from "./components/CatalogView";
import { AccountView } from "./components/AccountView";
import { SettingsView } from "./components/SettingsView";
import { AboutView } from "./components/AboutView";
import { DetailPanel } from "./components/DetailPanel";
import { Toasts } from "./components/Toasts";
import { DealCard } from "./components/DealCard";
import { api } from "./lib/client";

type View = "deals" | "watch" | "catalog" | "account" | "settings" | "about";

function useOnline(): boolean {
  const [online, setOnline] = useState(typeof navigator === "undefined" ? true : navigator.onLine);
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);
  return online;
}

function hitToDeal(hit: SearchHit): Deal {
  return {
    appId: hit.appId,
    name: hit.name,
    image: hit.image,
    discountPercent: hit.discountPercent,
    originalPrice: hit.originalPrice,
    finalPrice: hit.price,
    currency: hit.currency,
    platforms: hit.platforms,
    storeUrl: hit.storeUrl,
    reviewPercent: hit.reviewPercent,
  };
}

/** 未开启「只看关注」时用它，避免 watchIds 每次变化都把整个列表重算一遍 */
const EMPTY_WATCH_IDS: ReadonlySet<number> = new Set();

export default function App() {
  const radar = useRadar();
  const { snapshot, booting, refreshing } = radar;
  const online = useOnline();

  const [view, setView] = useState<View>("deals");
  const [query, setQuery] = useState("");
  const [watchOnly, setWatchOnly] = useState(false);
  // 只保存 appId：渲染时从最新的 deals / 关注报价 / 搜索命中里还原，刷新后详情不会停在旧快照
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [selectedFallback, setSelectedFallback] = useState<Deal | null>(null);
  const [remoteHits, setRemoteHits] = useState<SearchHit[]>([]);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [freeMode, setFreeMode] = useState(false);
  const [category, setCategory] = useState(0);
  const [fxRates, setFxRates] = useState<Record<string, number> | undefined>();
  const [library, setLibrary] = useState<LibraryGame[]>([]);
  const [wishlist, setWishlist] = useState<WishlistItem[]>([]);

  const settings = snapshot?.settings;
  const currency = regionCurrency(settings?.country ?? "cn");
  const watchIds = useMemo(() => new Set((snapshot?.watchlist ?? []).map((item) => item.appId)), [snapshot?.watchlist]);

  useEffect(() => {
    document.documentElement.dataset.theme = settings?.theme ?? "dark";
  }, [settings?.theme]);

  // 全站搜索：本地折扣里找不到时，向 Steam 商店补一次
  useEffect(() => {
    if (view !== "deals" || freeMode || category > 0 || query.trim().length < 2) {
      setRemoteHits([]);
      setRemoteLoading(false);
      return;
    }
    let alive = true;
    setRemoteLoading(true);
    const timer = setTimeout(() => {
      api
        .search(query.trim())
        .then((hits) => alive && setRemoteHits(hits.slice(0, 12)))
        .catch(() => alive && setRemoteHits([]))
        .finally(() => alive && setRemoteLoading(false));
    }, 550);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [query, view, freeMode, category, settings?.country]);

  // 汇率：每次刷新后拉取一次（服务端 6 小时缓存）
  useEffect(() => {
    let alive = true;
    api
      .fxRates()
      .then((rates) => alive && setFxRates(rates ?? undefined))
      .catch(() => alive && setFxRates(undefined));
    return () => {
      alive = false;
    };
  }, [snapshot?.meta.lastRefreshAt]);

  const accountId = snapshot?.steamAccount?.steamId;
  const marks = snapshot?.steamMarks;
  const wishlistIdSet = useMemo(() => new Set(marks?.wishlistIds ?? []), [marks]);
  const cartIdSet = useMemo(() => new Set(marks?.cartIds ?? []), [marks]);

  const refreshSteamLists = useCallback(async () => {
    if (!accountId) return;
    try {
      const [lib, wish] = await Promise.allSettled([api.steamLibrary(accountId), api.steamWishlist(accountId)]);
      if (lib.status === "fulfilled") setLibrary(lib.value);
      if (wish.status === "fulfilled") setWishlist(wish.value);
      await api.steamMarks(accountId);
      await radar.sync();
    } catch (error) {
      // 鸿蒙等宿主没有 steam* 接口时，这里拿到的是可读提示而不是「未知方法」
      radar.toast(error instanceof Error ? error.message : "刷新 Steam 收藏与游戏库失败", "error");
    }
  }, [accountId, radar]);

  useEffect(() => {
    if (!accountId) {
      setLibrary([]);
      setWishlist([]);
      return;
    }
    let alive = true;
    Promise.allSettled([api.steamLibrary(accountId), api.steamWishlist(accountId)]).then(([lib, wish]) => {
      if (!alive) return;
      if (lib.status === "fulfilled") setLibrary(lib.value);
      if (wish.status === "fulfilled") setWishlist(wish.value);
    });
    void api.steamMarks(accountId).catch(() => {});
    return () => {
      alive = false;
    };
  }, [accountId, snapshot?.meta.lastRefreshAt]);

  const fx = useMemo(
    () => ({ home: settings?.homeCurrency ?? "CNY", rates: fxRates }),
    [settings?.homeCurrency, fxRates],
  );

  const deals = snapshot?.deals ?? [];

  const selectedDeal = useMemo(() => {
    if (selectedId == null) return null;
    const live = deals.find((deal) => deal.appId === selectedId);
    if (live) return live;
    const entry = snapshot?.watchlist.find((item) => item.appId === selectedId);
    const fallback = selectedFallback?.appId === selectedId ? selectedFallback : undefined;
    if (fallback) {
      // 全站搜索命中的游戏不在本地库里：价格/详情保留搜索命中对象，名称图片可跟随关注条目更新
      return entry ? { ...fallback, name: entry.name || fallback.name, image: entry.image ?? fallback.image } : fallback;
    }
    // 关注列表里的游戏可能不在当前折扣库里：用最新报价还原，避免抽屉停在点击时的旧价格
    if (entry) return dealFromQuote(entry, snapshot?.watchQuotes[String(selectedId)]);
    return null;
  }, [deals, selectedFallback, selectedId, snapshot?.watchQuotes, snapshot?.watchlist]);

  // 正在查看的游戏从列表/关注/搜索结果里都消失了：关闭抽屉，避免之后又“自动打开”
  useEffect(() => {
    if (selectedId != null && !selectedDeal) {
      setSelectedId(null);
      setSelectedFallback(null);
    }
  }, [selectedDeal, selectedId]);

  const categorySet = category > 0 ? category : 0;
  const filterWatchIds = watchOnly ? watchIds : EMPTY_WATCH_IDS;
  const filtered = useMemo(
    () =>
      pickDeals(
        deals,
        {
          query,
          minDiscount: settings?.minDiscount ?? 0,
          platform: settings?.onlyPlatform ?? "all",
          watchOnly,
          watchIds: filterWatchIds,
        },
        settings?.sort ?? "discount",
        settings?.sortDirection ?? "desc",
      ),
    [
      deals,
      filterWatchIds,
      query,
      settings?.minDiscount,
      settings?.onlyPlatform,
      settings?.sort,
      settings?.sortDirection,
      watchOnly,
    ],
  );

  const shown = useMemo(
    () => (categorySet > 0 ? filtered.filter((deal) => deal.tagIds?.includes(categorySet)) : filtered),
    [filtered, categorySet],
  );

  const lowIds = useMemo(() => {
    const ids = new Set<number>();
    const history = snapshot?.history ?? {};
    // lowest 现在始终是当前区域货币；有分币种记录时只和同一币种比，避免跨币种误判史低
    const lowest = snapshot?.lowestByCurrency?.[currency] ?? snapshot?.lowest ?? {};
    for (const deal of deals) {
      const points = (history[String(deal.appId)] ?? []).filter((point) => (point.currency ?? currency) === currency);
      const low = lowest[String(deal.appId)];
      if (points.length >= 2 && low != null && (deal.currency ?? currency) === currency && low === deal.finalPrice) {
        ids.add(deal.appId);
      }
    }
    return ids;
  }, [currency, deals, snapshot?.history, snapshot?.lowest, snapshot?.lowestByCurrency]);

  const selectedEntry = useMemo(
    () => snapshot?.watchlist.find((item) => item.appId === selectedId),
    [snapshot?.watchlist, selectedId],
  );

  const closeDetail = useCallback(() => {
    setSelectedId(null);
    setSelectedFallback(null);
  }, []);

  const openDeal = useCallback((deal: Deal) => {
    setSelectedId(deal.appId);
    setSelectedFallback(null);
  }, []);

  // 全部游戏 / 免费游戏来自 Steam 商店目录，不在本地折扣快照里，也不是关注条目。
  // 这类卡片必须把点击到的对象留作兜底，否则 selectedDeal 算不出东西，
  // 下面的「详情消失就关闭抽屉」effect 会立刻把抽屉关掉，表现成点了没反应。
  const openCatalogDeal = useCallback((deal: Deal) => {
    setSelectedId(deal.appId);
    setSelectedFallback(deal);
  }, []);

  const inspectHit = useCallback(async (hit: SearchHit) => {
    const base = hitToDeal(hit);
    setSelectedId(hit.appId);
    setSelectedFallback(base);
    try {
      const details = await api.details(hit.appId);
      if (details) setSelectedFallback((current) => (current?.appId === hit.appId ? { ...base, ...details } : current));
    } catch {
      /* 离线时保留基本信息 */
    }
  }, []);

  const handleToggleWatch = useCallback(
    (deal: Pick<Deal, "appId" | "name" | "image">) => {
      void radar.toggleWatch(deal);
    },
    [radar.toggleWatch],
  );

  // 登录后才能加购：走的是登录窗口留下的商店会话，购物车跟着账号走
  const [cartBusyId, setCartBusyId] = useState<number | null>(null);
  const canAddToCart = Boolean(snapshot?.steamAccount);
  const handleAddToCart = useCallback(
    async (deal: Deal) => {
      if (cartBusyId === deal.appId) return;
      setCartBusyId(deal.appId);
      try {
        await api.addToCart(deal.appId);
        radar.toast(`${deal.name} 已加入购物车，可在 Steam 客户端查看`, "success");
      } catch (error) {
        radar.toast(error instanceof Error ? error.message : "加入购物车失败", "error");
      } finally {
        setCartBusyId(null);
      }
    },
    [cartBusyId, radar.toast],
  );

  const ensureWatched = useCallback(
    async (deal: Deal) => {
      if (!watchIds.has(deal.appId)) {
        await api.watch({ appId: deal.appId, name: deal.name, image: deal.image });
      }
    },
    [watchIds],
  );

  const saveTarget = useCallback(
    async (appId: number, targetPrice?: number) => {
      const deal = selectedDeal?.appId === appId ? selectedDeal : deals.find((item) => item.appId === appId);
      try {
        if (deal && !watchIds.has(appId)) {
          await ensureWatched(deal);
        }
        await api.updateWatch(appId, { targetPrice: targetPrice ?? null });
        await radar.sync();
        radar.toast(
          targetPrice != null ? `目标价已设为 ${formatMoney(targetPrice, currency)}` : "已清除目标价",
          "success",
        );
      } catch (error) {
        radar.toast(error instanceof Error ? error.message : "保存目标价失败", "error");
      }
    },
    [currency, deals, ensureWatched, radar, selectedDeal, watchIds],
  );

  const saveNote = useCallback(
    async (appId: number, note: string) => {
      const deal = selectedDeal?.appId === appId ? selectedDeal : deals.find((item) => item.appId === appId);
      try {
        if (deal && !watchIds.has(appId)) await ensureWatched(deal);
        await api.updateWatch(appId, { note });
        await radar.sync();
        radar.toast("备注已保存", "success");
      } catch (error) {
        radar.toast(error instanceof Error ? error.message : "保存备注失败", "error");
      }
    },
    [deals, ensureWatched, radar, selectedDeal, watchIds],
  );

  const setNotifyAny = useCallback(
    async (appId: number, notifyAny: boolean) => {
      try {
        await api.updateWatch(appId, { notifyAny });
        await radar.sync();
      } catch (error) {
        radar.toast(error instanceof Error ? error.message : "保存提醒设置失败", "error");
      }
    },
    [radar],
  );

  const removeWatch = useCallback(
    async (appId: number) => {
      try {
        await api.unwatch(appId);
        await radar.sync();
        radar.toast("已取消关注");
      } catch (error) {
        radar.toast(error instanceof Error ? error.message : "取消关注失败", "error");
      }
    },
    [radar],
  );

  const changeSettings = useCallback(
    (patch: Parameters<typeof radar.updateSettings>[0]) => {
      void radar.updateSettings(patch);
    },
    [radar],
  );

  const changeRegion = useCallback((code: string) => {
    const region = REGIONS.find((item) => item.code === code);
    void api.updateSettings({ country: code, language: region?.language ?? settings?.language });
  }, [settings?.language]);

  const loginSteam = useCallback(async () => {
    await api.steamLogin();
    await radar.sync();
    radar.toast("Steam 登录成功", "success");
  }, [radar]);

  const logoutSteam = useCallback(async () => {
    try {
      await api.steamLogout();
      await radar.sync();
      radar.toast("已退出 Steam 登录", "info");
    } catch (error) {
      radar.toast(error instanceof Error ? error.message : "退出 Steam 登录失败", "error");
    }
  }, [radar]);

  const watchWishlist = useCallback(
    async (item: { appId: number; name: string; capsule: string }) => {
      if (watchIds.has(item.appId)) {
        radar.toast(`${item.name} 已在关注列表`, "info");
        return;
      }
      try {
        await api.watch({ appId: item.appId, name: item.name, image: item.capsule });
        await radar.sync();
        radar.toast(`已关注 ${item.name}`, "success");
      } catch (error) {
        radar.toast(error instanceof Error ? error.message : `关注 ${item.name} 失败`, "error");
      }
    },
    [watchIds, radar],
  );

  const prevCountryRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const current = settings?.country;
    if (prevCountryRef.current !== undefined && current && prevCountryRef.current !== current) {
      const label = REGIONS.find((region) => region.code === current)?.label ?? current;
      radar.toast(`已切换到 ${label}，正在刷新该区域折扣…`, "info");
      void radar.refresh(true);
    }
    prevCountryRef.current = current;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings?.country]);

  const updateTargetFromRow = useCallback(
    async (appId: number, targetPrice?: number) => {
      try {
        await api.updateWatch(appId, { targetPrice: targetPrice ?? null });
        await radar.sync();
      } catch (error) {
        radar.toast(error instanceof Error ? error.message : "保存目标价失败", "error");
      }
    },
    [radar],
  );

  const lastRefresh = snapshot?.meta.lastRefreshAt ?? null;
  const offline = !online || Boolean(snapshot?.meta.lastRefreshError);
  const shownRemote = remoteHits.filter(
    (hit) => !deals.some((deal) => deal.appId === hit.appId) && hit.name.toLowerCase().includes(query.trim().toLowerCase()),
  );

  // 全站搜索有结果、库内没命中时，不再显示「没有匹配的折扣」空状态
  const hideLocalGrid = query.trim().length >= 2 && filtered.length === 0 && (shownRemote.length > 0 || remoteLoading);

  const subtitle =
    view === "deals"
      ? `${deals.length} 个折扣在库里 · ${lastRefresh ? `${formatRelativeTime(lastRefresh)}更新` : "尚未更新"}${offline ? " · 离线" : ""}`
      : view === "watch"
        ? `${snapshot?.watchlist.length ?? 0} 个关注 · ${offline ? "离线查看" : "自动刷新中"}`
        : view === "catalog"
          ? `${REGIONS.find((item) => item.code === settings?.country)?.label ?? "中国"} · 完整游戏目录（含非打折）`
          : view === "account"
            ? snapshot?.steamAccount
              ? `${snapshot.steamAccount.personaName} · 游戏库与愿望单`
              : "登录 Steam 查看游戏库与愿望单"
            : `v${radar.appInfo?.version ?? "1.8.0"} · ${REGIONS.find((item) => item.code === settings?.country)?.label ?? "中国"}`;

  const diagnostics = useMemo(() => {
    const info = radar.appInfo;
    return [
      `版本：${info?.version ?? "?"}`,
      `平台：${info?.platform ?? "?"} / ${info?.os ?? "?"}`,
      `区域：${settings?.country ?? "?"}  语言：${settings?.language ?? "?"}`,
      `折扣：${deals.length}  关注：${snapshot?.watchlist.length ?? 0}`,
      `上次刷新：${snapshot?.meta.lastRefreshAt ? new Date(snapshot.meta.lastRefreshAt).toLocaleString("zh-CN") : "无"}`,
      `刷新错误：${snapshot?.meta.lastRefreshError ?? "无"}`,
      `更新状态：${radar.update.phase}${radar.update.message ? ` · ${radar.update.message}` : ""}`,
      `代理：${settings?.proxyMode ?? "?"} ${settings?.proxyRules ?? ""}`.trim(),
      `翻译源：${settings?.translationProvider ?? "?"}`,
    ].join("\n");
  }, [radar.appInfo, radar.update, settings, deals.length, snapshot]);

  const title =
    view === "deals"
      ? "折扣雷达"
      : view === "watch"
        ? "我的关注"
        : view === "catalog"
          ? "全部游戏"
          : view === "account"
            ? "Steam 账号"
            : view === "settings"
              ? "设置"
              : "关于";

  return (
    <div className="app">
      <nav className="rail" aria-label="主导航">
        <div className="rail__brand" title="Steam 折扣雷达">
          <RadarMark />
        </div>
        <div className="rail__nav">
          <button type="button" className={`rail__item ${view === "deals" ? "is-active" : ""}`} onClick={() => setView("deals")}>
            <Tag size={18} />
            <span>折扣</span>
          </button>
          <button type="button" className={`rail__item ${view === "watch" ? "is-active" : ""}`} onClick={() => setView("watch")}>
            <Star size={18} />
            <span>关注</span>
            {(snapshot?.watchlist.length ?? 0) > 0 && <i className="rail__count">{snapshot?.watchlist.length}</i>}
          </button>
          <button type="button" className={`rail__item ${view === "catalog" ? "is-active" : ""}`} onClick={() => setView("catalog")}>
            <LayoutGrid size={18} />
            <span>全部游戏</span>
          </button>
          <button type="button" className={`rail__item ${view === "account" ? "is-active" : ""}`} onClick={() => setView("account")}>
            <User size={18} />
            <span>账号</span>
          </button>
          <button type="button" className={`rail__item ${view === "settings" ? "is-active" : ""}`} onClick={() => setView("settings")}>
            <Settings2 size={18} />
            <span>设置</span>
          </button>
          <button type="button" className={`rail__item ${view === "about" ? "is-active" : ""}`} onClick={() => setView("about")}>
            <Info size={18} />
            <span>关于</span>
          </button>
        </div>
        <div className="rail__spacer" />
        <div className="rail__watermark" aria-hidden="true">
          STEAM DEAL RADAR
        </div>
        <div className="rail__foot" title="当前版本">
          v{radar.appInfo?.version ?? "1.8.0"}
        </div>
      </nav>

      <main className="main">
        <TopBar
          title={title}
          subtitle={subtitle}
          query={query}
          onQuery={setQuery}
          showSearch={view === "deals" || view === "watch" || view === "catalog"}
          refreshing={refreshing}
          onRefresh={() => void radar.refresh(true)}
          settings={view === "deals" || view === "catalog" || view === "watch" ? settings ?? null : null}
          showDealFilters={view === "deals"}
          onRegionChange={(code) => void changeRegion(code)}
          freeMode={freeMode}
          onToggleFreeMode={() => setFreeMode((value) => !value)}
          category={category}
          onCategoryChange={(id) => setCategory(id)}
          steamAccount={snapshot?.steamAccount ?? null}
          library={library}
          wishlist={wishlist}
          watchIds={watchIds}
          onOpenStore={(appId) => void api.openStore(appId)}
          onWatchWishlist={watchWishlist}
          onRefreshMarks={() => void refreshSteamLists()}
          watchOnly={watchOnly}
          onToggleWatchOnly={() => setWatchOnly((value) => !value)}
          onChangeSettings={changeSettings}
        />

        <div className="content">
          {!online && (
            <div className="banner banner--warn">
              <WifiOff size={15} />
              <span className="banner__grow">当前网络不可用，正在展示本地缓存的折扣与关注价格，恢复网络后会自动更新。</span>
            </div>
          )}

          {snapshot?.meta.lastRefreshError && (
            <div className="banner banner--error">
              <AlertTriangle size={15} />
              <span className="banner__grow">{snapshot.meta.lastRefreshError}</span>
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => {
                  void api.copyText(diagnostics);
                  radar.toast("诊断信息已复制，反馈时粘贴即可", "success");
                }}
              >
                复制诊断
              </button>
              <button type="button" className="btn btn--sm" onClick={() => void radar.refresh(true)}>
                <RefreshCw size={12} /> 重试
              </button>
            </div>
          )}

          {offline && !snapshot?.meta.lastRefreshError && (snapshot?.meta.dealCount ?? 0) > 0 && (
            <div className="banner">
              <WifiOff size={15} />
              <span className="banner__grow">离线模式：以下数据缓存于 {formatRelativeTime(lastRefresh)}，仍可查看、搜索和调整关注。</span>
            </div>
          )}

          {view === "deals" && (
            <>
              {freeMode && (
                <CatalogView
                  variant="free"
                  query={query}
                  currency={currency}
                  watchIds={watchIds}
                  lowIds={lowIds}
                  onSelect={openCatalogDeal}
                  onToggleWatch={handleToggleWatch}
                  fx={fx}
                  category={category}
                  regionKey={settings?.country ?? ""}
                  key={`free-${settings?.country ?? ""}`}
                  wishlistIds={wishlistIdSet}
                  cartIds={cartIdSet}
                  canAddToCart={canAddToCart}
                  cartBusyId={cartBusyId}
                  onAddToCart={(deal) => void handleAddToCart(deal)}
                />
              )}

              {!freeMode && query.trim().length >= 2 && (shownRemote.length > 0 || remoteLoading) && (
                <>
                  <div className="section-head">
                    <h2>
                      <Sparkles size={13} style={{ verticalAlign: "-1px", marginRight: 5 }} />
                      Steam 全站搜索
                    </h2>
                    <span>{remoteLoading ? "搜索中…" : `${shownRemote.length} 个结果`}</span>
                  </div>
                  <div className="grid">
                    {shownRemote.map((hit) => (
                      <DealCard
                        key={hit.appId}
                        deal={hitToDeal(hit)}
                        watched={watchIds.has(hit.appId)}
                        isLow={false}
                        currency={currency}
                        onSelect={() => void inspectHit(hit)}
                        onToggleWatch={handleToggleWatch}
                      />
                    ))}
                  </div>
                  {shown.length > 0 && (
                    <div className="section-head">
                      <h2>库内折扣</h2>
                      <span>{shown.length} 个</span>
                    </div>
                  )}
                </>
              )}

              {!freeMode && !hideLocalGrid && (
                <DealGrid
                  deals={shown}
                  watchIds={watchIds}
                  lowIds={lowIds}
                  currency={currency}
                  loading={booting}
                  offline={(snapshot?.meta.dealCount ?? 0) === 0}
                  onSelect={openDeal}
                  onToggleWatch={handleToggleWatch}
                  onRefresh={() => void radar.refresh(true)}
                  fx={fx}
                  wishlistIds={wishlistIdSet}
                  cartIds={cartIdSet}
                  canAddToCart={canAddToCart}
                  cartBusyId={cartBusyId}
                  onAddToCart={(deal) => void handleAddToCart(deal)}
                />
              )}
            </>
          )}

          {view === "catalog" && (
            <CatalogView
              query={query}
              currency={currency}
              watchIds={watchIds}
              lowIds={lowIds}
              onSelect={openCatalogDeal}
              onToggleWatch={handleToggleWatch}
              fx={fx}
              category={category}
              regionKey={settings?.country ?? ""}
              key={`catalog-${settings?.country ?? ""}`}
              wishlistIds={wishlistIdSet}
              cartIds={cartIdSet}
              canAddToCart={canAddToCart}
              cartBusyId={cartBusyId}
              onAddToCart={(deal) => void handleAddToCart(deal)}
            />
          )}

          {view === "account" && (
            <AccountView
              account={snapshot?.steamAccount ?? null}
              platform={radar.appInfo?.platform ?? "web"}
              onLogin={loginSteam}
              onLogout={logoutSteam}
              cartIds={snapshot?.steamMarks?.cartIds ?? []}
              onOpenCart={() => void api.openExternal("https://store.steampowered.com/cart/")}
              onRefreshMarks={() => void refreshSteamLists()}
            />
          )}

          {view === "watch" && (
            <WatchList
              watchlist={snapshot?.watchlist ?? []}
              quotes={snapshot?.watchQuotes ?? {}}
              deals={deals}
              currency={currency}
              onSelect={openDeal}
              onRemove={(appId) => void removeWatch(appId)}
              onTarget={(appId, value) => void updateTargetFromRow(appId, value)}
              onNotifyAny={(appId, value) => void setNotifyAny(appId, value)}
              onOpenStore={(appId) => void api.openStore(appId)}
              onBrowse={() => {
                setView("deals");
                setQuery("");
              }}
              query={query}
              onClearQuery={() => {
                setQuery("");
                setCategory(0);
              }}
              category={category}
            />
          )}

          {view === "about" && (
            <AboutView
              appInfo={radar.appInfo}
              update={radar.update}
              onCheckUpdate={() => void radar.checkUpdate()}
              onInstallUpdate={() => void api.installUpdate().catch((error) => radar.toast(error instanceof Error ? error.message : "更新失败", "error"))}
              onOpen={(url) => void api.openExternal(url)}
              diagnostics={diagnostics}
              onCopy={(text) => {
                void api.copyText(text);
                radar.toast("诊断信息已复制", "success");
              }}
            />
          )}

          {view === "settings" && settings && (
            <SettingsView
              settings={settings}
              appInfo={radar.appInfo}
              watchCount={snapshot?.watchlist.length ?? 0}
              dealCount={deals.length}
              lastRefreshAt={lastRefresh}
              onChange={changeSettings}
              onRefresh={() => void radar.refresh(true)}
              onTestNotify={() => void api.testNotification()}
              onExport={() => void radar.exportData()}
              onImport={radar.importData}
              onToast={radar.toast}
            />
          )}
        </div>
      </main>

      {selectedDeal && (
        <DetailPanel
          deal={selectedDeal}
          entry={selectedEntry}
          currency={currency}
          isLow={lowIds.has(selectedDeal.appId)}
          translationTarget={settings?.translationTarget}
          translationProvider={settings?.translationProvider}
          language={settings?.language}
          fx={fx}
          history={snapshot?.history[String(selectedDeal.appId)] ?? []}
          onClose={closeDetail}
          onToggleWatch={handleToggleWatch}
          onSaveTarget={(appId, targetPrice) => void saveTarget(appId, targetPrice)}
          onSaveNote={(appId, note) => void saveNote(appId, note)}
          onNotifyAny={(appId, value) => void setNotifyAny(appId, value)}
          canAddToCart={canAddToCart}
          inCart={cartIdSet.has(selectedDeal.appId)}
          cartBusy={cartBusyId === selectedDeal.appId}
          onAddToCart={(deal) => void handleAddToCart(deal)}
        />
      )}

      <Toasts items={radar.toasts} />
    </div>
  );
}

function RadarMark() {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="8.2" stroke="currentColor" strokeWidth="1.6" opacity="0.55" />
      <circle cx="12" cy="12" r="4.6" stroke="currentColor" strokeWidth="1.6" opacity="0.8" />
      <circle cx="12" cy="12" r="1.5" fill="currentColor" />
      <path d="M12 12 L18.4 5.6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}
