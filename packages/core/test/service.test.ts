import { describe, expect, it } from "vitest";
import { RadarService } from "../src/service";
import { RadarStore } from "../src/store";
import type { Deal, HttpClient, StorageAdapter } from "../src/types";

class MemoryAdapter implements StorageAdapter {
  data: string | null = null;
  async read() {
    return this.data;
  }
  async write(value: string) {
    this.data = value;
  }
}

const CACHED: Deal = {
  appId: 1,
  name: "Cached Game",
  discountPercent: 10,
  finalPrice: 900,
  currency: "CNY",
  platforms: { windows: true, mac: false, linux: false },
  storeUrl: "https://store.steampowered.com/app/1",
};

function row(appId: number, price: number): string {
  return `<a class="search_result_row" data-ds-appid="${appId}">
  <div class="search_capsule"><img src="https://cdn/${appId}.jpg"></div>
  <span class="title">Game ${appId}</span>
  <div class="search_price_discount_combined" data-price-final="${price}">
    <div class="discount_block" data-price-final="${price}" data-discount="50">
      <div class="discount_pct">-50%</div>
      <div class="discount_original_price">¥ ${price / 50}.00</div>
      <div class="discount_final_price">¥ ${price / 100}.00</div>
    </div>
  </div>
</a>`;
}

function payload(appIds: number[]): string {
  return JSON.stringify({ success: 1, results_html: appIds.map((id) => row(id, 1000)).join("") });
}

describe("RadarService.refresh", () => {
  it("有页面失败时保留旧缓存并如实报错", async () => {
    const store = new RadarStore(new MemoryAdapter(), () => 1);
    await store.load();
    store.mergeDeals([CACHED]);

    const http: HttpClient = async (url) => {
      if (url.includes("featuredcategories")) return JSON.stringify({});
      const start = Number(new URL(url).searchParams.get("start"));
      if (start === 0) return payload([2]);
      throw new Error("HTTP 429");
    };
    const service = new RadarService({ http, store, now: () => 1 });
    await service.init();

    const result = await service.refresh();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("部分页面");
    expect(store.deals.map((deal) => deal.appId).sort()).toEqual([1, 2]);
    expect(store.state.lastRefreshError).toContain("部分页面");
  });

  it("全部成功时整体替换缓存", async () => {
    const store = new RadarStore(new MemoryAdapter(), () => 1);
    await store.load();
    store.mergeDeals([CACHED]);

    const http: HttpClient = async (url) => {
      if (url.includes("featuredcategories")) return JSON.stringify({});
      return payload([3]);
    };
    const service = new RadarService({ http, store, now: () => 1 });
    await service.init();

    const result = await service.refresh();
    expect(result.ok).toBe(true);
    expect(store.deals.map((deal) => deal.appId)).toEqual([3]);
    expect(store.state.lastRefreshError).toBeNull();
  });

  it("刷新途中切换区域会按新设置重抓，而不是复用旧结果", async () => {
    const store = new RadarStore(new MemoryAdapter(), () => 1);
    await store.load();

    const requested: string[] = [];
    const http: HttpClient = async (url) => {
      if (url.includes("featuredcategories")) return JSON.stringify({});
      requested.push(new URL(url).searchParams.get("cc") ?? "");
      await new Promise((resolve) => setTimeout(resolve, 30));
      return payload([1]);
    };
    const service = new RadarService({ http, store, now: () => 1 });
    await service.init();

    const first = service.refresh();
    store.updateSettings({ country: "us" });
    const second = service.refresh();
    await Promise.all([first, second]);

    expect(requested).toContain("cn");
    expect(requested).toContain("us");
    expect(store.deals).toHaveLength(1);
  });
});
