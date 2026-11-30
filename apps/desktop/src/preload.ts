import { contextBridge, ipcRenderer } from "electron";

// 由 scripts/build-main.mjs 通过 esbuild define 注入，跟 package.json 版本一致
declare const __APP_VERSION__: string;

type Listener = (event: unknown) => void;
const listeners = new Set<Listener>();

ipcRenderer.on("radar:event", (_event, payload: unknown) => {
  for (const listener of listeners) {
    try {
      listener(payload);
    } catch {
      /* 忽略渲染层异常 */
    }
  }
});

contextBridge.exposeInMainWorld("radar", {
  platform: "electron",
  version: __APP_VERSION__,
  async invoke(method: string, payload?: unknown): Promise<unknown> {
    const response = (await ipcRenderer.invoke("radar:invoke", method, payload ?? null)) as
      | { ok: true; result: unknown }
      | { ok: false; error: string };
    if (!response || response.ok !== true) {
      throw new Error(response && "error" in response ? response.error : "调用失败");
    }
    return response.result;
  },
  onEvent(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
});
