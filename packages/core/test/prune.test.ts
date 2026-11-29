import { describe, expect, it } from "vitest";
import { RadarStore } from "../src/store";
import type { StorageAdapter } from "../src/types";

class MemoryAdapter implements StorageAdapter {
  data: string | null = null;
  writes = 0;
  async read() {
    return this.data;
  }
  async write(value: string) {
    this.writes += 1;
    this.data = value;
  }
}

describe("prunePriceHistory", () => {
  it("只保留当前折扣与关注项的价格记录", () => {
    const store = new RadarStore(new MemoryAdapter(), () => 1);
    store.recordPrice(1, 1000, 10, "CNY");
    store.recordPrice(2, 2000, 20, "CNY");
    store.recordPrice(3, 3000, 30, "CNY");
    expect(Object.keys(store.state.history)).toHaveLength(3);

    store.prunePriceHistory(new Set([1]));
    expect(Object.keys(store.state.history)).toEqual(["1"]);
    expect(Object.keys(store.state.lowest)).toEqual(["1"]);
    expect(Object.keys(store.state.lowestByCurrency.CNY ?? {})).toEqual(["1"]);
  });
});
