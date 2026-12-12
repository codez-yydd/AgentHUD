/** AGENTHUD_PERF=1 + tauri dev。只保留当前窗口的计数，不记录参数、响应内容或历史快照。 */
import { invoke as call, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import { listen as subscribe, type EventCallback, type EventName, type Options } from "@tauri-apps/api/event";
export * from "@tauri-apps/api/core";
export * from "@tauri-apps/api/event";

type Counter = { calls: number; bytes: number };
const counters = new Map<string, Counter>();
const encoder = new TextEncoder();

function measure(name: string, value: unknown) {
  const entry = counters.get(name) ?? { calls: 0, bytes: 0 };
  entry.calls++;
  try {
    entry.bytes += value instanceof ArrayBuffer || ArrayBuffer.isView(value)
      ? value.byteLength
      : encoder.encode(JSON.stringify(value) ?? "").byteLength;
  } catch {
    // 诊断失败不得阻断 IPC。
  }
  counters.set(name, entry);
}

export async function invoke<T>(cmd: string, args?: InvokeArgs, options?: InvokeOptions) {
  measure("request/" + cmd, args);
  const result = await call<T>(cmd, args, options);
  measure("response/" + cmd, result);
  return result;
}

export function listen<T>(name: EventName, handler: EventCallback<T>, options?: Options) {
  return subscribe<T>(name, (event) => {
    measure("event/" + name, event.payload);
    handler(event);
  }, options);
}

function snapshot() {
  const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  return {
    window: location.pathname,
    elapsedMs: Math.round(performance.now()),
    heapBytes: memory?.usedJSHeapSize ?? null,
    nodes: document.getElementsByTagName("*").length,
    ipc: Object.fromEntries(Array.from(counters, ([name, entry]) => [name, { ...entry }])),
  };
}

if (import.meta.env.DEV) {
  Object.assign(window, { agentHudPerf: snapshot });
  const timer = window.setInterval(() => console.info("[AgentHUD perf]", JSON.stringify(snapshot())), 60_000);
  import.meta.hot?.dispose(() => window.clearInterval(timer));
}
