import { expect, it } from "vitest";

const { exports } = (await import("cloudflare:workers" as string)) as {
  exports: { default: { fetch(input: string): Promise<Response> } };
};

function request(path: string, key: string, domain = "first.example") {
  return exports.default
    .fetch(`https://example.test/${path}?key=${key}&domain=${domain}`)
    .then((response) => response.json());
}

it("shares accepted data across separate requests that construct their own filter", async () => {
  const key = crypto.randomUUID();
  expect(await request("read", key)).toMatchObject({ unavailable: true });
  expect(await request("refresh", key)).toMatchObject({ matched: true });
  expect(await request("read", key)).toMatchObject({ matched: true });
  await request("background", key, "next.example");
  await expect.poll(() => request("read", key, "next.example")).toMatchObject({ matched: true });
});

it("does not await another request’s I/O or roll back its newer accepted attempt", async () => {
  const key = crypto.randomUUID();
  const slow = request("slow", key, "old.example");
  await expect.poll(() => request("status", key), { interval: 2 }).toBe(true);
  expect(await request("refresh", key, "new.example")).toMatchObject({
    matched: true,
  });
  await slow;
  expect(await request("read", key, "new.example")).toMatchObject({
    matched: true,
  });
});

it("starts one background load for concurrent stale requests, but cold, blocking and explicit loads run", async () => {
  const key = crypto.randomUUID();
  const loads = () => request("loads", key) as Promise<{ started: number; finished: number }>;
  const all = (path: string) => Promise.all(Array.from({ length: 5 }, () => request(path, key)));

  // Nothing is accepted yet, so each request needs its own result.
  for (const result of await all("cold")) expect(result).toMatchObject({ matched: true });
  expect(await loads()).toEqual({ started: 5, finished: 5 });

  // The second round shows that a finished load clears its marker.
  for (const started of [6, 7]) {
    for (const result of await all("stale")) expect(result).toMatchObject({ matched: true });
    await expect.poll(async () => (await loads()).finished).toBe(started);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await loads()).toEqual({ started, finished: started });
  }

  await all("blocking");
  expect((await loads()).started).toBe(12);
  await all("refresh");
  expect((await loads()).started).toBe(17);
});
