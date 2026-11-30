import { useState } from "react";
import type { SteamAccount } from "@radar/core";
import { friendlyError } from "@radar/core";
import { Loader2, LogOut, RefreshCw, ShoppingCart, User } from "lucide-react";

interface AccountViewProps {
  account: SteamAccount | null;
  platform: "electron" | "harmony" | "web";
  onLogin: () => Promise<void>;
  onLogout: () => Promise<void>;
  /** 当前账号购物车里的 appId（来自登录态 userdata） */
  cartIds?: number[];
  onOpenCart?: () => void;
  onRefreshMarks?: () => void;
}

function hintForPrivacy(account: SteamAccount): string {
  if (account.privacyState === 3) return "";
  return "你的 Steam 隐私设置为「私密/仅好友」，游戏库和愿望单需要设为公开才能在顶栏看到。";
}

export function AccountView({ account, platform, onLogin, onLogout, cartIds, onOpenCart, onRefreshMarks }: AccountViewProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleLogin = async () => {
    setBusy(true);
    setError(null);
    try {
      await onLogin();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="settings">
      <section className="panel">
        <div className="panel__head">
          <span className="panel__icon">
            <User size={16} />
          </span>
          <div>
            <h2>Steam 账号</h2>
            <p>登录后查看顶栏的「游戏库 / 愿望单」，卡片上会标记已收藏与购物车</p>
          </div>
        </div>

        {account ? (
          <>
            <div className="account-profile">
              {account.avatar && (
                <img className="account-avatar" src={account.avatar} alt={account.personaName} referrerPolicy="no-referrer" />
              )}
              <div className="account-profile__info">
                <b>{account.personaName}</b>
                <span>Steam ID {account.steamId} · 登录于 {new Date(account.loggedInAt).toLocaleString("zh-CN")}</span>
              </div>
              <button type="button" className="btn btn--sm" onClick={() => void onLogout()}>
                <LogOut size={13} /> 退出登录
              </button>
            </div>
            {hintForPrivacy(account) && <p className="hint hint--error">{hintForPrivacy(account)}</p>}

            <div className="account-cart">
              <span className="account-cart__count">
                <ShoppingCart size={14} />
                购物车 {cartIds?.length ?? 0} 件
              </span>
              <div className="account-cart__actions">
                {onRefreshMarks && (
                  <button type="button" className="btn btn--sm" onClick={() => void onRefreshMarks()}>
                    <RefreshCw size={12} /> 刷新
                  </button>
                )}
                {onOpenCart && (
                  <button type="button" className="btn btn--sm" onClick={() => void onOpenCart()}>
                    <ShoppingCart size={12} /> 打开 Steam 购物车
                  </button>
                )}
              </div>
            </div>
            <p className="hint">
              详情页与卡片上的「购物车」按钮会直接把游戏加进这个账号，Steam 客户端里也能看到；
              结账仍需在 Steam 里完成。
            </p>
            <p className="hint">
              游戏库与愿望单入口在顶栏（排序按钮左侧）；刷新列表会同时更新卡片上的「已收藏 / 购物车」标记。
              应用只保存 Steam ID，不保存账号密码。
            </p>
          </>
        ) : (
          <>
            <p className="hint">
              点击「登录 Steam」会在应用内打开 Steam 官方登录页，应用只保存你的 Steam ID，不会接触账号密码。
            </p>
            {platform === "electron" && (
              <div style={{ marginTop: 12, display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void handleLogin()}>
                  {busy ? <Loader2 size={13} className="spin" /> : <User size={13} />}
                  {busy ? "请在弹出的窗口中完成登录…" : "登录 Steam"}
                </button>
              </div>
            )}
            {platform !== "electron" && <p className="hint hint--error">Steam 登录与游戏库/愿望单目前仅桌面端支持。</p>}
            {error && <p className="hint hint--error">{error}</p>}
          </>
        )}
      </section>
    </div>
  );
}
