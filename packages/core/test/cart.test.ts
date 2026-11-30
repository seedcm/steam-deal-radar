import { describe, expect, it } from "vitest";
import { RadarService } from "../src/service";
import { RadarStore } from "../src/store";
import { explainCartUnavailable, parseAddToCartForm, parseUserData } from "../src/steam";
import type { HttpClient, StorageAdapter } from "../src/types";

class MemoryAdapter implements StorageAdapter {
  data: string | null = null;
  async read() {
    return this.data;
  }
  async write(value: string) {
    this.data = value;
  }
}

const APP_PAGE = `<html><body>
  <form name="add_to_cart_377" action="https://store.steampowered.com/cart/addtocart?redirect=1" method="POST">
    <input type="hidden" name="snr" value="1_5_9__403">
    <input type="hidden" name="originating_snr" value="1_direct-navigation__">
    <input type="hidden" name="action" value="add_to_cart">
    <input type="hidden" name="sessionid" value="8c22818e71a98de46f340691">
    <input type="hidden" name="subid" value="377">
  </form>
</body></html>`;

const CART_PAGE = `<html><body><script>window.g_rgCart = {"line_items":[{"appid":70,"qty":1},{"appid":220,"qty":1}]};</script></body></html>`;

describe("parseAddToCartForm", () => {
  it("摘出 packageid 与会话 id", () => {
    expect(parseAddToCartForm(APP_PAGE)).toEqual({
      subid: "377",
      sessionid: "8c22818e71a98de46f340691",
      snr: "1_5_9__403",
      originatingSnr: "1_direct-navigation__",
    });
  });

  it("没有加购表单时返回 null", () => {
    expect(parseAddToCartForm("<html><body>免费开玩</body></html>")).toBeNull();
  });

  it("字段顺序颠倒也能读出来", () => {
    const html = '<form name="add_to_cart_9" method="POST"><input value="abc" name="sessionid"><input value="9" name="subid"></form>';
    expect(parseAddToCartForm(html)).toMatchObject({ subid: "9", sessionid: "abc" });
  });
});

describe("explainCartUnavailable", () => {
  it("给出可读原因", () => {
    expect(explainCartUnavailable('<div id="login_form"></div>')).toContain("登录状态已失效");
    expect(explainCartUnavailable("<div>您已经拥有这款游戏</div>")).toContain("已经拥有");
    expect(explainCartUnavailable("<div>免费开玩</div>")).toContain("免费开玩");
    expect(explainCartUnavailable("<div>当前地区不可用</div>")).toContain("不可购买");
    expect(explainCartUnavailable("<div>别的页面</div>")).toContain("没有找到可加入购物车的版本");
  });
});

describe("parseUserData", () => {
  it("读出购物车与愿望单", () => {
    const body = JSON.stringify({ rgAppsInCart: [70, 220], rgWishlist: [10, "20", null] });
    expect(parseUserData(body)).toEqual({ cartIds: [70, 220], wishlistIds: [10, 20] });
  });

  it("未登录（空对象）时返回 null，交给调用方兜底", () => {
    expect(parseUserData("{}")).toBeNull();
    expect(parseUserData("<html>login</html>")).toBeNull();
  });
});

describe("RadarService.steamMarks", () => {
  it("登录态下用 userdata 一次拿全购物车和愿望单", async () => {
    const asked: string[] = [];
    const http: HttpClient = async (url) => {
      asked.push(url);
      return JSON.stringify({ rgAppsInCart: [70], rgWishlist: [10, 20] });
    };
    const store = new RadarStore(new MemoryAdapter(), () => 1);
    const service = new RadarService({ http, store, now: () => 1 });
    await service.init();

    const marks = await service.steamMarks("76561198010940181");

    expect(marks.cartIds).toEqual([70]);
    expect(marks.wishlistIds).toEqual([10, 20]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("dynamicstore/userdata");
  });

  it("会话失效时退回公开愿望单 + 购物车页面解析", async () => {
    const http: HttpClient = async (url) => {
      if (url.includes("dynamicstore")) return "{}";
      if (url.includes("wishlistdata")) return JSON.stringify({ 10: { name: "Game" } });
      return CART_PAGE;
    };
    const store = new RadarStore(new MemoryAdapter(), () => 1);
    const service = new RadarService({ http, store, now: () => 1 });
    await service.init();

    const marks = await service.steamMarks("76561198010940181");

    expect(marks.cartIds).toEqual([70, 220]);
    expect(marks.wishlistIds).toContain(10);
  });
});

describe("RadarService.addToCart", () => {
  const makeService = async (http: HttpClient) => {
    const store = new RadarStore(new MemoryAdapter(), () => 1);
    const service = new RadarService({ http, store, now: () => 1000 });
    await service.init();
    store.setSteamAccount({ steamId: "76561198010940181", personaName: "tester", loggedInAt: 1 });
    return { store, service };
  };

  it("按网页按钮的方式 POST packageid，并刷新购物车标记", async () => {
    const calls: { url: string; method?: string; body?: string }[] = [];
    const http: HttpClient = async (url, init) => {
      calls.push({ url, method: init?.method, body: init?.body });
      if (url.includes("/app/70/")) return APP_PAGE;
      return CART_PAGE;
    };
    const { store, service } = await makeService(http);

    const result = await service.addToCart(70);

    expect(result).toEqual({ appId: 70, added: true, cartIds: [70, 220] });
    const post = calls.find((call) => call.method === "POST");
    expect(post?.url).toBe("https://store.steampowered.com/cart/addtocart?redirect=1");
    const form = new URLSearchParams(post?.body ?? "");
    expect(form.get("subid")).toBe("377");
    expect(form.get("sessionid")).toBe("8c22818e71a98de46f340691");
    expect(form.get("action")).toBe("add_to_cart");
    expect(store.steamMarks?.cartIds).toEqual([70, 220]);
    // 加购不能动愿望单
    expect(store.steamMarks?.wishlistIds).toEqual([]);
  });

  it("没有加购表单时抛出可读错误，且不改动购物车标记", async () => {
    const http: HttpClient = async () => "<html><body>您已经拥有这款游戏</body></html>";
    const { store, service } = await makeService(http);

    await expect(service.addToCart(70)).rejects.toThrow("已经拥有");
    expect(store.steamMarks).toBeNull();
  });

  it("购物车没确认到该游戏时报错并带上原因", async () => {
    const http: HttpClient = async (url) => (url.includes("/app/") ? APP_PAGE : CART_PAGE);
    const { service } = await makeService(http);

    await expect(service.addToCart(400)).rejects.toThrow("没有把这款游戏加进购物车");
  });

  it("登录态失效时提示重新登录", async () => {
    const http: HttpClient = async (url) =>
      url.includes("/app/") ? APP_PAGE : '<html><body><div id="login_form"></div></body></html>';
    const { service } = await makeService(http);

    await expect(service.addToCart(400)).rejects.toThrow("重新登录");
  });
});
