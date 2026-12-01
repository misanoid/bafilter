import { afterEach, expect, it, vi } from "vitest";
import { createMxChecker, type MxOptions } from "../src/core/doh-mx";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
/** A checker whose cached results no other test can see. */
function isolated(options: MxOptions, fetcher: typeof fetch) {
  return createMxChecker(options, fetcher, crypto.randomUUID());
}
const domain = "company.example";
const answer = (type: number, data: string, name = domain) => ({
  name: `${name}.`,
  type,
  data,
  TTL: 120,
});
it("follows owner and aliases, caches mail records and isolates resolver errors", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ Status: 2 }))
    .mockResolvedValueOnce(
      Response.json({
        Status: 0,
        Answer: [answer(5, "provider.example."), answer(15, "10 target.example.", "provider.example")],
      }),
    );
  const mx = isolated({ resolvers: ["https://first.example", "https://second.example"] }, fetcher);
  expect(await mx(domain)).toBe(true);
  expect(await mx(domain)).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it.each([
  [0, "0 .", false],
  [0, "10 mail.example.", true],
  [3, "", false],
] as const)("handles MX status %s answer %s", async (status, data, allowed) => {
  const fetcher = vi.fn(async () =>
    Response.json({ Status: status, Answer: data ? [answer(15, data)] : [] }),
  );
  expect(await isolated({}, fetcher)(domain)).toBe(allowed);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it("distinguishes implicit MX from unrelated addresses and no DNS data", async () => {
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    const q = new URL(String(input)).searchParams.get("type");
    return Response.json({
      Status: 0,
      Answer:
        q === "A" ? [answer(1, "192.0.2.1")] : [answer(15, "10 mx.example.", "unrelated.example")],
    });
  });
  expect(await isolated({}, fetcher)(domain)).toBe(true);
  expect(await isolated({ acceptImplicitMx: false }, fetcher)(domain)).toBe(false);
  expect(await isolated({}, async () => Response.json({ Status: 0 }))(domain)).toBe(false);
});
it("does not cache transient failures", async () => {
  const fetcher = vi.fn(async () => Response.json({ Status: 2 }));
  const scope = "transient-failures";
  const mx = createMxChecker({ failureMode: "block" }, fetcher, scope);
  expect(await mx(domain)).toBe(false);
  expect(await mx(domain)).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(await createMxChecker({}, fetcher, scope)(domain)).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(6);
});

/** Counts the DNS requests of a new checker, so zero means a shared cached result. */
async function requests(scope: string, options: MxOptions = {}, name = domain) {
  const fetcher = vi.fn(async () =>
    Response.json({ Status: 0, Answer: [answer(15, "10 mx.example.", name)] }),
  );
  expect(await createMxChecker(options, fetcher, scope)(name)).toBe(true);
  return fetcher.mock.calls.length;
}
it("shares results by scope, resolvers and cache settings rather than fetch identity", async () => {
  expect(await requests("shared")).toBe(1);
  expect(await requests("shared")).toBe(0);
  for (const options of [
    { resolvers: ["https://one.example"] },
    { resolvers: ["https://two.example"] },
    { resolvers: ["https://one.example", "https://two.example"] },
    { cache: { maxEntries: 10 } },
    { cache: { positiveTtlMs: 1000 } },
    { cache: { negativeTtlMs: 1000 } },
  ] satisfies MxOptions[]) {
    expect(await requests("shared", options), JSON.stringify(options)).toBe(1);
    expect(await requests("shared", structuredClone(options))).toBe(0);
  }
  expect(await requests("another")).toBe(1);
});
it("applies each checker's policy to the shared DNS results", async () => {
  const scope = "policies";
  const fetcher = vi.fn(async (input: RequestInfo | URL) =>
    new URL(String(input)).searchParams.get("type") === "A"
      ? Response.json({ Status: 0, Answer: [answer(1, "192.0.2.1")] })
      : Response.json({ Status: 0 }),
  );
  expect(await createMxChecker({}, fetcher, scope)(domain)).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(3);
  const offline = vi.fn(async () => {
    throw new Error("offline");
  });
  const strict = { acceptImplicitMx: false, failureMode: "block", timeoutMs: 50 } as const;
  expect(await createMxChecker(strict, offline, scope)(domain)).toBe(false);
  expect(await createMxChecker({ failureMode: "block" }, offline, scope)(domain)).toBe(true);
  expect(offline).not.toHaveBeenCalled();
});
it("expires entries by their own TTL, evicts the oldest and can be disabled", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  expect(await requests("ttl")).toBe(1);
  vi.advanceTimersByTime(119_999);
  expect(await requests("ttl")).toBe(0);
  vi.advanceTimersByTime(1);
  expect(await requests("ttl")).toBe(1);
  expect(await requests("ttl")).toBe(0);

  const small = { cache: { maxEntries: 2 } };
  expect(await requests("lru", small, "a.example")).toBe(1);
  expect(await requests("lru", small, "b.example")).toBe(1);
  expect(await requests("lru", small, "a.example")).toBe(0);
  expect(await requests("lru", small, "c.example")).toBe(1);
  expect(await requests("lru", small, "a.example")).toBe(0);
  expect(await requests("lru", small, "b.example")).toBe(1);

  for (const cache of [{ maxEntries: 0 }, { positiveTtlMs: 0 }]) {
    expect(await requests("disabled", { cache })).toBe(1);
    expect(await requests("disabled", { cache })).toBe(1);
  }
});
it("bounds the number of scopes and keeps the one in use", async () => {
  const mx = createMxChecker({}, async () => Response.json({ Status: 3 }), "scope-kept");
  for (let i = 0; i < 40; i++) {
    expect(await mx(domain)).toBe(false);
    expect(await requests(`scope-${i}`)).toBe(1);
  }
  const unused = vi.fn();
  expect(await createMxChecker({}, unused, "scope-kept")(domain)).toBe(false);
  expect(unused).not.toHaveBeenCalled();
  expect(await requests("scope-39")).toBe(0);
  expect(await requests("scope-0")).toBe(1);
});
it("resolves the global fetch per call and calls a custom fetch without a receiver", async () => {
  const mx = createMxChecker({}, undefined, "global-fetch");
  const replacement = vi.fn(async () => Response.json({ Status: 3 }));
  vi.stubGlobal("fetch", replacement);
  expect(await mx(domain)).toBe(false);
  expect(replacement).toHaveBeenCalledOnce();

  const receivers: unknown[] = [];
  const custom = async function (this: unknown) {
    receivers.push(this);
    return Response.json({ Status: 3 });
  };
  expect(await isolated({}, custom)(domain)).toBe(false);
  expect(receivers).toEqual([undefined]);
});
