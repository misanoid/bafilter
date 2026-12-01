import assert from "node:assert/strict";
import { cpus } from "node:os";
import { createEmailFilter, emailFilter } from "@misanoid/bafilter";
import { BloomFilter } from "@misanoid/bafilter/bloom";
import { buildFilter } from "@misanoid/bafilter/build";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { bench, describe } from "vitest";

console.info(`Node ${process.version}, ${process.platform}/${process.arch}, ${cpus()[0]?.model}`);

for (const size of [1024, 500_000]) {
  const domains = Array.from({ length: size }, (_, i) => `mail${i}.test`);
  const bytes = buildFilter(domains, { builtAt: 0 });
  const engine = createEmailFilter({
    sources: { type: "loader", key: `bench-${size}`, load: async () => bytes },
    refresh: { mode: "manual" },
    failureMode: "block",
    allowlist: ["partner.test"],
  });
  await engine.refresh();
  const [stats] = engine.getStats();
  assert.equal(stats.count, size);
  assert.equal(stats.kind, size === 1024 ? "exact" : "bloom");
  const label = `${stats.kind}, ${size} domains, ${bytes.byteLength} bytes`;

  const probeCount = Math.min(size, 8192);
  const members = Array.from(
    { length: probeCount },
    (_, i) => domains[Math.floor((i * size) / probeCount)],
  );
  const absent = members.map((domain) => `other-${domain}`);

  describe(`Artifact (${label})`, () => {
    bench(
      "buildFilter",
      () => {
        buildFilter(domains, { builtAt: 0 });
      },
      { iterations: 5, warmupIterations: 1 },
    );
    if (stats.kind === "bloom") {
      bench("BloomFilter.deserialize", () => {
        BloomFilter.deserialize(bytes);
      });
    }
  });

  if (stats.kind === "bloom") {
    const bloom = BloomFilter.deserialize(bytes);
    describe(`BloomFilter.has (${probeCount} lookups per sample)`, () => {
      for (const [name, probes, expected] of [
        ["hit", members, probeCount],
        ["miss", absent, 0],
      ]) {
        bench(name, () => {
          let matches = 0;
          for (const domain of probes) if (bloom.has(domain)) matches++;
          assert.equal(matches, expected);
        });
      }
    });
  }

  const cases = [
    ["disposable domain", members.map((d) => `user@${d}`), "disposable", members[0]],
    ["disposable parent", members.map((d) => `user@sub.${d}`), "disposable", members[0]],
    ["unlisted domain", absent.map((d) => `user@${d}`), "default", undefined],
    [
      "allowlisted parent",
      members.map((_, i) => `user@sub${i}.partner.test`),
      "allowlist",
      "partner.test",
    ],
  ];
  for (const [, emails, source, matchedDomain] of cases) {
    const verdict = await engine.check(emails[0]);
    assert.equal(verdict.source, source);
    assert.equal(verdict.matchedDomain, matchedDomain);
    assert.equal(verdict.allowed, source !== "disposable");
  }
  describe(`Warm engine.check (${label}, one email per sample)`, () => {
    for (const [name, emails] of cases) {
      let index = 0;
      bench(name, async () => {
        await engine.check(emails[index++ % emails.length]);
      });
    }
  });

  if (stats.kind === "bloom") {
    const baseURL = "http://localhost:3000";
    const auth = betterAuth({
      baseURL,
      secret: "ThisSecretIsOnlyUsedForTheLocalBenchmark.",
      database: memoryAdapter({ user: [], account: [], session: [], verification: [] }),
      emailAndPassword: { enabled: true },
      rateLimit: { enabled: false },
      logger: { disabled: true },
      plugins: [emailFilter({ engine })],
    });
    const bodies = members.map((domain) =>
      JSON.stringify({ name: "Bench", email: `user@${domain}`, password: "benchmark-only" }),
    );
    const signup = (body) =>
      auth.handler(
        new Request(`${baseURL}/api/auth/sign-up/email`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        }),
      );
    const response = await signup(bodies[0]);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "DISPOSABLE_EMAIL");
    describe(`Better Auth handler (${label}, one request per sample)`, () => {
      let index = 0;
      bench("reject disposable signup", async () => {
        const response = await signup(bodies[index++ % bodies.length]);
        assert.equal(response.status, 400);
      });
    });
  }
}
