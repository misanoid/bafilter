import { createFilterStore } from "../../src/core/store.js";

let slowStartedFor = "";
const loads = new Map<string, { started: number; finished: number }>();

export default {
  async fetch(request: Request, _env: unknown, ctx: { waitUntil(promise: Promise<unknown>): void }) {
    const url = new URL(request.url);
    const path = url.pathname;
    const key = url.searchParams.get("key") ?? "default";
    if (path === "/status") return Response.json(slowStartedFor === key);
    if (path === "/loads") return Response.json(loads.get(key));
    const input = url.searchParams.get("domain") ?? "first.example";
    const slow = ["/slow", "/cold", "/stale", "/blocking"].includes(path);
    const background = ["/background", "/cold", "/stale"].includes(path);
    const store = createFilterStore({
      sources: {
        type: "loader",
        key,
        load: async () => {
          const count = loads.get(key) ?? { started: 0, finished: 0 };
          loads.set(key, count);
          count.started++;
          if (path === "/slow") slowStartedFor = key;
          if (slow) await new Promise((resolve) => setTimeout(resolve, 120));
          count.finished++;
          return [input];
        },
      },
      refresh: {
        mode: background ? "background" : path === "/blocking" ? "blocking" : "manual",
        intervalMs: 0,
      },
      waitUntil: (promise) => ctx.waitUntil(promise),
    });
    if (path === "/refresh" || path === "/slow") await store.refresh();
    const result = await store.lookup([input]);
    return Response.json({
      matched: !!result.matchedDomain,
      unavailable: result.unavailable,
    });
  },
};
