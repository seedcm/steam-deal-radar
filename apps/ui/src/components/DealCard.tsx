import { memo } from "react";
import type { Deal } from "@radar/core";
import { convertMoney, formatCountdown, formatMoney } from "@radar/core";
import { Check, Loader2, ShoppingCart, Star, ThumbsUp } from "lucide-react";
import { Img } from "./Img";
import { PlatformIcons } from "./PlatformIcons";

interface DealCardProps {
  deal: Deal;
  watched: boolean;
  isLow: boolean;
  currency: string;
  onSelect: (deal: Deal) => void;
  onToggleWatch: (deal: Deal) => void;
  /** 汇率换算：home 为目标币种，rates 为 { 币种: 兑 1 USD 汇率 } */
  fx?: { home: string; rates?: Record<string, number> };
  /** 登录后：已在愿望单 / 已在购物车 */
  wishlisted?: boolean;
  inCart?: boolean;
  /** 登录后显示「添加到购物车」，未登录时不渲染 */
  canAddToCart?: boolean;
  cartBusy?: boolean;
  onAddToCart?: (deal: Deal) => void;
}

export const DealCard = memo(function DealCard({
  deal,
  watched,
  isLow,
  currency,
  onSelect,
  onToggleWatch,
  fx,
  wishlisted,
  inCart,
  canAddToCart,
  cartBusy,
  onAddToCart,
}: DealCardProps) {
  const finalText = deal.finalPriceText ?? formatMoney(deal.finalPrice, deal.currency ?? currency);
  const originalText = deal.originalPriceText ?? formatMoney(deal.originalPrice, deal.currency ?? currency);
  const countdown = formatCountdown(deal.discountEndsAt);
  const discounted = deal.discountPercent > 0;
  // 免费开玩的游戏没有可加购的 package，不显示按钮
  const isFree = deal.finalPrice === 0;

  return (
    <div
      className={`card ${watched ? "is-watched" : ""}`}
      role="button"
      tabIndex={0}
      onClick={() => onSelect(deal)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(deal);
        }
      }}
      aria-label={discounted ? `${deal.name}，折扣 ${deal.discountPercent}%` : deal.name}
    >
      <div className="card__media">
        <Img src={deal.image} alt={deal.name} />
        {discounted && <span className="badge">−{deal.discountPercent}%</span>}
        {(wishlisted || inCart) && (
          <span className="card__marks">
            {wishlisted && <i className="mark mark--wish">已收藏</i>}
            {inCart && <i className="mark mark--cart">购物车</i>}
          </span>
        )}
        <button
          type="button"
          className={`star ${watched ? "is-on" : ""}`}
          aria-label={watched ? "取消关注" : "加入关注"}
          aria-pressed={watched}
          onClick={(event) => {
            event.stopPropagation();
            onToggleWatch(deal);
          }}
        >
          <Star size={15} fill={watched ? "currentColor" : "none"} />
        </button>
        {canAddToCart && !isFree && (
          <button
            type="button"
            className={`star card-cart ${inCart ? "is-on" : ""}`}
            aria-label={inCart ? `${deal.name} 已在购物车` : `把 ${deal.name} 加入购物车`}
            aria-pressed={Boolean(inCart)}
            disabled={cartBusy || inCart}
            title={inCart ? "已在购物车" : "添加到购物车"}
            onClick={(event) => {
              event.stopPropagation();
              onAddToCart?.(deal);
            }}
          >
            {cartBusy ? (
              <Loader2 size={15} className="spin" />
            ) : inCart ? (
              <Check size={15} />
            ) : (
              <ShoppingCart size={15} />
            )}
          </button>
        )}
      </div>

      <div className="card__body">
        <div className="card__name" title={deal.name}>
          {deal.name}
        </div>

        <div className="card__meta">
          {typeof deal.reviewPercent === "number" && (
            <span className="review" title={deal.reviewSummary}>
              <ThumbsUp size={11} />
              <b>{deal.reviewPercent}%</b>
            </span>
          )}
          <PlatformIcons platforms={deal.platforms} />
          {countdown && (
            <>
              <span className="dot" />
              <span className="tag-soon">{countdown}</span>
            </>
          )}
        </div>

        <div className="price-row">
          <span className={`price ${isLow ? "price--low" : ""}`}>{finalText}</span>
          {discounted && <span className="price-old">{originalText}</span>}
          {fx && deal.currency && deal.currency !== fx.home && deal.finalPrice != null && (
            <span className="price-fx">
              ≈ {formatMoney(convertMoney(deal.finalPrice, deal.currency, fx.home, fx.rates) ?? undefined, fx.home)}
            </span>
          )}
          {isLow && <span className="tag-low">史低</span>}
        </div>
      </div>
    </div>
  );
});
