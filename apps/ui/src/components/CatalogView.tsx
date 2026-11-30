import { useEffect, useRef, useState } from "react";
import type { Deal } from "@radar/core";
import { friendlyError } from "@radar/core";
import { Loader2, RefreshCw } from "lucide-react";
import { api } from "../lib/client";
import { DealCard } from "./DealCard";

interface CatalogViewProps {
  query: string;
  currency: string;
  watchIds: Set<number>;
  lowIds: Set<number>;
  onSelect: (deal: Deal) => void;
  onToggleWatch: (deal: Deal) => void;
  /** "all" = 全部游戏目录；"free" = 免费游戏 */
  variant?: "all" | "free";
  fx?: { home: string; rates?: Record<string, number> };
  /** 全局类别筛选（0 = 全部），由顶栏传入 */
  category?: number;
  /** 区域变化后重新加载 */
  regionKey?: string;
  wishlistIds?: Set<number>;
  cartIds?: Set<number>;
  canAddToCart?: boolean;
  cartBusyId?: number | null;
  onAddToCart?: (deal: Deal) => void;
}

/** 全部游戏 / 免费游戏：Steam 商店目录，按好评排序，可搜索、按类别筛选 */
export function CatalogView({
  query,
  currency,
  watchIds,
  lowIds,
  onSelect,
  onToggleWatch,
  variant = "all",
  fx,
  category = 0,
  regionKey = "",
  wishlistIds,
  cartIds,
  canAddToCart,
  cartBusyId,
  onAddToCart,
}: CatalogViewProps) {
  const [items, setItems] = useState<Deal[]>([]);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);
  const queryRef = useRef(query);
  queryRef.current = query;
  const categoryRef = useRef(category);
  categoryRef.current = category;
  const loadedRef = useRef(false);
  const regionRef = useRef(regionKey);

  const load = async (term: string, nextPage: number, replace: boolean, categoryNow: number) => {
    const id = ++requestId.current;
    setLoading(true);
    setError(null);
    try {
      const result = await api.catalog(term, nextPage, {
        free: variant === "free",
        category: categoryNow || undefined,
      });
      if (requestId.current !== id) return;
      setItems((previous) => {
        if (replace) return result;
        const seen = new Set(previous.map((item) => item.appId));
        return [...previous, ...result.filter((item) => !seen.has(item.appId))];
      });
      setPage(nextPage);
    } catch (err) {
      if (requestId.current !== id) return;
      setError(friendlyError(err));
    } finally {
      if (requestId.current === id) setLoading(false);
    }
  };

  // 搜索词 / 类别变化后防抖重载；首次挂载只发一次，并直接带上最新的 query / category
  // （以前挂载时会先发一次忽略筛选条件的请求，500ms 后再发一次，造成重复请求和结果闪烁）
  useEffect(() => {
    const delay = loadedRef.current ? 500 : 0;
    const timer = setTimeout(() => {
      loadedRef.current = true;
      void load(queryRef.current, 0, true, categoryRef.current);
    }, delay);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, category, variant]);

  // 区域变化：立刻按当前筛选条件重载，并先清空旧区域结果，避免闪一下旧币种/未过滤的数据
  useEffect(() => {
    if (regionRef.current === regionKey) return;
    regionRef.current = regionKey;
    setItems([]);
    setPage(0);
    void load(queryRef.current, 0, true, categoryRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [regionKey]);

  const title = variant === "free" ? "免费游戏" : "全部游戏";
  const subtitle = variant === "free" ? "免费开玩 · 按好评排序" : "完整目录（含非打折）· 按好评排序";

  return (
    <div className="catalog">
      <div className="section-head">
        <h2>{title}</h2>
        <span>{items.length} 个 · {subtitle}</span>
      </div>

      <p className="hint" style={{ margin: "0 0 12px" }}>
        {variant === "free"
          ? "Steam 商店的免费游戏；类别和搜索在上方顶栏操作。"
          : "Steam 商店完整目录（不限于打折）；类别和搜索在上方顶栏操作。"}
      </p>

      {error && (
        <div className="banner banner--error">
          <span className="banner__grow">{error}</span>
          <button type="button" className="btn btn--sm" onClick={() => void load(queryRef.current, 0, true, categoryRef.current)}>
            <RefreshCw size={12} /> 重试
          </button>
        </div>
      )}

      {items.length === 0 && loading && (
        <div className="empty">
          <Loader2 size={20} className="spin" />
          <h3>正在读取{title}…</h3>
        </div>
      )}

      {items.length === 0 && !loading && !error && (
        <div className="empty">
          <h3>没有找到游戏</h3>
          <p>换个类别或关键词试试。</p>
        </div>
      )}

      {items.length > 0 && (
        <div className="grid">
          {items.map((deal) => (
            <DealCard
              key={deal.appId}
              deal={deal}
              watched={watchIds.has(deal.appId)}
              isLow={lowIds.has(deal.appId)}
              currency={currency}
              onSelect={onSelect}
              onToggleWatch={onToggleWatch}
              fx={fx}
              wishlisted={wishlistIds?.has(deal.appId)}
              inCart={cartIds?.has(deal.appId)}
              canAddToCart={canAddToCart}
              cartBusy={cartBusyId === deal.appId}
              onAddToCart={onAddToCart}
            />
          ))}
        </div>
      )}

      {items.length > 0 && !loading && (
        <button
          type="button"
          className="btn catalog__more"
          onClick={() => void load(queryRef.current, page + 1, false, categoryRef.current)}
        >
          加载更多
        </button>
      )}
      {loading && items.length > 0 && (
        <p className="hint catalog__loading">
          <Loader2 size={12} className="spin" /> 加载中…
        </p>
      )}
    </div>
  );
}
