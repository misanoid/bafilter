import { describe, expect, it, vi } from "vitest";
import { createEmailFilter, type EngineOptions, type Verdict } from "../src/core/engine";
import type { Canonicalization } from "../src/core/normalize";
import type { Source } from "../src/core/store";
it("evaluates explicit rules before providers and handles domain ancestry at public suffix boundaries", async () => {
  const engine = createEmailFilter({
    sources: { type: "domains", domains: ["mx.example", "co.uk"] },
    allowlist: ["user@gmail.com", "sales@corp.example"],
    blocklist: ["gmail.com", "corp.example"],
    blockFreeProviders: true,
    blockedTlds: ["invalid"],
  });
  expect(await engine.check("u.ser+one@gmail.com")).toMatchObject({
    allowed: true,
    source: "allowlist",
  });
  expect(await engine.check("sales+ops@corp.example")).toMatchObject({
    allowed: false,
    source: "blocklist",
  });
  expect(await engine.check("x@hotmail.com")).toMatchObject({ code: "FREE_EMAIL_NOT_ALLOWED" });
  expect(await engine.check("x@mx.invalid")).toMatchObject({ code: "BLOCKED_TLD" });
  expect(await engine.check("x@a.mx.example")).toMatchObject({
    code: "DISPOSABLE_EMAIL",
    matchedDomain: "mx.example",
  });
  expect(await engine.check("x@tenant.co.uk")).toMatchObject({ allowed: true });
  const hosts = createEmailFilter({ sources: [], blocklist: ["blogspot.com", "co.uk"] });
  expect(await hosts.check("u@x.blogspot.com")).toMatchObject({
    code: "BLOCKED_EMAIL",
    matchedDomain: "blogspot.com",
  });
  expect((await hosts.check("u@tenant.co.uk")).allowed).toBe(true);
  expect((await engine.explain("invalid")).steps).toEqual([{ step: "syntax", result: "deny" }]);
});
it("inherits required domains within PSL boundaries and keeps individual mailboxes exact", async () => {
  const filter = createEmailFilter({
    sources: [],
    allowlistMode: "require",
    allowlist: ["company.co.uk", "github.io", "co.jp", "u.ser@gmail.com"],
  });
  for (const email of [
    "a@company.co.uk",
    "a@team.eu.company.co.uk",
    "a@team.tenant.github.io",
    "user+tag@gmail.com",
  ]) {
    expect(await filter.explain(email), email).toMatchObject({
      allowed: true,
      steps: expect.arrayContaining([{ step: "allowlist", result: "match" }]),
    });
  }
  for (const email of [
    "a@notcompany.co.uk",
    "a@company.co.uk.other",
    "a@other.co.jp",
    "user@sub.gmail.com",
    "another@gmail.com",
  ]) {
    expect(await filter.check(email), email).toMatchObject({
      source: "allowlist",
      code: "EMAIL_NOT_ALLOWLISTED",
    });
  }
});

describe("address and domain precedence", () => {
  const address = "fired@company.com";
  const domain = "company.com";
  const none: string[] = [];
  const allow = { step: "allowlist", result: "allow" };
  const match = { step: "allowlist", result: "match" };
  const miss = { step: "allowlist", result: "miss" };
  const deny = { step: "blocklist", result: "deny" };
  const unlisted = { step: "allowlist", result: "deny" };
  const pass = { step: "blocklist", result: "miss" };

  it.each([
    // allowlist, blocklist, override trace, require trace
    [[address], none, [allow], [match, pass]],
    [[address], [address], [allow], [match, deny]],
    [[address], [domain], [allow], [match, deny]],
    [[address], [address, domain], [allow], [match, deny]],
    [[domain], none, [allow], [match, pass]],
    [[domain], [address], [match, deny], [match, deny]],
    [[domain], [domain], [allow], [match, deny]],
    [[domain], [address, domain], [match, deny], [match, deny]],
    [[address, domain], [address], [allow], [match, deny]],
    [[address, domain], [domain], [allow], [match, deny]],
    [[address, domain], [address, domain], [allow], [match, deny]],
    [none, none, [miss, pass], [unlisted]],
    [none, [address], [miss, deny], [unlisted]],
    [none, [domain], [miss, deny], [unlisted]],
  ])("allowlist %j with blocklist %j", async (allowlist, blocklist, override, require) => {
    for (const [allowlistMode, expected] of [
      ["override", override],
      ["require", require],
    ] as const) {
      const filter = createEmailFilter({ sources: [], allowlistMode, allowlist, blocklist });
      const { steps, ...verdict } = await filter.explain(address);
      expect(steps.filter(({ step }) => step.endsWith("list"))).toEqual(expected);
      const last = expected.at(-1);
      expect(verdict).toEqual(await filter.check(address));
      expect(verdict.allowed).toBe(last === allow || last === pass);
      expect(verdict.source).toBe(last === pass ? "default" : last?.step);
      expect(verdict.matchedDomain).toBe(last === allow || last === deny ? domain : undefined);
      if (!verdict.allowed)
        expect(verdict.code).toBe(last === deny ? "BLOCKED_EMAIL" : "EMAIL_NOT_ALLOWLISTED");
    }
  });
});

describe("exact address comparison", () => {
  async function matches(
    list: "allowlist" | "blocklist",
    entry: string,
    email: string,
    canonicalize?: Canonicalization,
  ) {
    const filter = createEmailFilter({
      sources: [],
      [list]: [entry],
      allowlistMode: list === "allowlist" ? "require" : "override",
      canonicalize,
    });
    const verdict = await filter.check(email);
    expect(verdict.email).toBe(email);
    return verdict.allowed === (list === "allowlist");
  }

  it.each([
    // canonicalize.plus, tag ignored by the allowlist, by the blocklist, for Gmail, for another domain
    [undefined, { allowlist: false, blocklist: true }, true, undefined],
    [true, { allowlist: true, blocklist: true }, true, true],
    [false, { allowlist: false, blocklist: false }, false, false],
    [["GoogleMail.com"], { allowlist: false, blocklist: false }, true, false],
    [["Example.com"], { allowlist: true, blocklist: true }, false, false],
  ])("applies plus: %j to each list", async (plus, onExample, onGmail, onOther) => {
    for (const list of ["allowlist", "blocklist"] as const) {
      const check = (entry: string, email: string) => matches(list, entry, email, { plus });
      expect(await check("user@example.com", "user+1@example.com")).toBe(onExample[list]);
      expect(await check("user@other.com", "user+1@other.com")).toBe(onOther ?? onExample[list]);
      for (const entry of ["u.ser@gmail.com", "user@googlemail.com"]) {
        expect(await check(entry, "us.er+1@googlemail.com")).toBe(onGmail);
        expect(await check(entry, "use.r+1@gmail.com")).toBe(onGmail);
        expect(await check(entry, "us.er@googlemail.com")).toBe(true);
        expect(await check(entry, "us.er@sub.gmail.com")).toBe(false);
      }
    }
  });

  it.each(["allowlist", "blocklist"] as const)(
    "matches a tagged %s entry only with that tag",
    async (list) => {
      for (const plus of [undefined, true, false, ["example.com", "gmail.com"]]) {
        const check = (entry: string, email: string) => matches(list, entry, email, { plus });
        const entry = "user+promo@example.com";
        expect(await check(entry, "user+promo@example.com")).toBe(true);
        for (const local of ["user", "user+other", "user+promo+more", "user+pro.mo", "us.er+promo"])
          expect(await check(entry, `${local}@example.com`), local).toBe(false);
        expect(await check("u.ser+promo@googlemail.com", "us.er+promo@gmail.com")).toBe(true);
        for (const local of ["user", "user+other", "user+pro.mo"])
          expect(await check("u.ser+promo@googlemail.com", `${local}@gmail.com`), local).toBe(false);
      }
    },
  );

  it("treats a leading plus as part of the mailbox in entries and checked addresses", async () => {
    for (const list of ["allowlist", "blocklist"] as const) {
      for (const domain of ["example.com", "gmail.com"]) {
        const check = (entry: string, local: string) =>
          matches(list, `${entry}@${domain}`, `${local}@${domain}`, { plus: true });
        expect(await check("+name", "+name")).toBe(true);
        expect(await check("+", "+")).toBe(true);
        for (const local of ["+", "+other", "name"]) expect(await check("+name", local)).toBe(false);
        expect(await check("user", "+user")).toBe(false);
      }
    }
  });

  it("keeps googlemail.com separate in domain rules and Gmail dots when disabled", async () => {
    const dots = { gmailDots: false };
    expect(await matches("blocklist", "gmail.com", "user@googlemail.com")).toBe(false);
    expect(await matches("blocklist", "u.ser@gmail.com", "user@gmail.com", dots)).toBe(false);
    expect(await matches("blocklist", "u.ser@gmail.com", "u.ser+1@googlemail.com", dots)).toBe(true);
  });
});

it("rejects an empty required allowlist before downstream checks and preserves syntax and plus errors", async () => {
  const customCheck = vi.fn(() => true);
  for (const allowlist of [undefined, []]) {
    const filter = createEmailFilter({
      allowlist,
      allowlistMode: "require",
      rejectPlusAddressing: true,
      customCheck,
    });
    expect((await filter.check("user@gmail.com")).code).toBe("EMAIL_NOT_ALLOWLISTED");
    expect((await filter.check("invalid")).code).toBe("INVALID_EMAIL_FORMAT");
    expect((await filter.check("u+tag@gmail.com")).code).toBe("PLUS_ADDRESSING_NOT_ALLOWED");
  }
  expect(customCheck).not.toHaveBeenCalled();
});

it("applies the blocklist and disposable checks to members of a required allowlist", async () => {
  const filter = createEmailFilter({
    sources: { type: "domains", domains: ["temp.company.com"] },
    allowlistMode: "require",
    allowlist: ["company.com"],
    blocklist: ["blocked@company.com"],
  });
  expect((await filter.check("blocked@company.com")).code).toBe("BLOCKED_EMAIL");
  expect((await filter.check("user@temp.company.com")).code).toBe("DISPOSABLE_EMAIL");
});

describe("TLD, trusted provider and free provider rules", () => {
  const domains = (...names: string[]): Source => ({ type: "domains", domains: names });
  const offline: Source = {
    type: "loader",
    key: "offline",
    load: async () => {
      throw new Error("offline");
    },
  };
  const allowed = { allowed: true, source: "default" } as const;
  const free = (matchedDomain: string) =>
    ({ source: "free", code: "FREE_EMAIL_NOT_ALLOWED", matchedDomain }) as const;
  const trusted = { sources: domains("gmail.com"), trustedProviders: true };

  it.each<[string, EngineOptions, Record<string, Partial<Verdict>>]>([
    [
      "allows only allowedTlds",
      { allowedTlds: ["com", ".ORG"] },
      {
        "a.com": allowed,
        "b.org": allowed,
        "com.net": { source: "tld", code: "BLOCKED_TLD", matchedDomain: "net" },
      },
    ],
    ["skips the disposable step for a trusted provider", trusted, { "gmail.com": allowed }],
    [
      "runs the disposable step when trust is off",
      { ...trusted, trustedProviders: false },
      { "gmail.com": { source: "disposable", code: "DISPOSABLE_EMAIL", matchedDomain: "gmail.com" } },
    ],
    [
      "runs the free step for a trusted provider",
      { ...trusted, blockFreeProviders: true },
      { "gmail.com": free("gmail.com") },
    ],
    [
      "runs the MX step for a trusted provider",
      { ...trusted, mx: true },
      { "gmail.com": { source: "mx", code: "NO_MX_RECORD" } },
    ],
    [
      "runs customCheck for a trusted provider",
      { ...trusted, customCheck: () => false },
      { "gmail.com": { source: "custom", code: "CUSTOM_BLOCKED" } },
    ],
    [
      "combines blockFreeProviders extend, exclude and source",
      {
        blockFreeProviders: {
          extend: ["extra.example"],
          exclude: ["gmail.com", "excluded.example"],
          source: domains("listed.example", "excluded.example"),
        },
      },
      {
        "extra.example": free("extra.example"),
        "outlook.com": free("outlook.com"),
        "listed.example": { ...free("listed.example"), filterSource: "domains" },
        "gmail.com": allowed,
        "excluded.example": allowed,
        "company.example": allowed,
      },
    ],
    [
      "blocks other domains when the free source is unavailable in block mode",
      { failureMode: "block", blockFreeProviders: { source: offline } },
      {
        "company.example": { source: "unavailable", code: "FILTER_UNAVAILABLE" },
        "gmail.com": free("gmail.com"),
      },
    ],
    [
      "allows other domains when the free source is unavailable in allow mode",
      { failureMode: "allow", blockFreeProviders: { source: offline } },
      { "company.example": allowed, "gmail.com": free("gmail.com") },
    ],
  ])("%s", async (_name, options, verdicts) => {
    const filter = createEmailFilter({
      sources: [],
      fetch: async () => Response.json({ Status: 3 }),
      cache: { keyPrefix: crypto.randomUUID() },
      ...options,
    });
    for (const [domain, verdict] of Object.entries(verdicts))
      expect(await filter.check(`user@${domain}`), domain).toMatchObject(verdict);
  });
});

it("rejects an invalid allowlist mode at configuration time", () => {
  // @ts-expect-error JavaScript callers can supply an invalid mode.
  expect(() => createEmailFilter({ allowlistMode: "required" })).toThrow(/allowlistMode/);
});

it("keeps DNS checks and request-specific custom policies independent", async () => {
  const fetcher = vi.fn(async () => Response.json({ Status: 3 }));
  const f = createEmailFilter({
    sources: [],
    allowlist: ["corp.example"],
    allowlistMode: "require",
    fetch: fetcher,
    cache: { keyPrefix: "independent-checks" },
    mx: true,
    customCheck: ({ intent }) => intent === "invite",
  });
  expect((await f.check("u@corp.example", { mx: false, intent: "invite" })).allowed).toBe(true);
  expect((await f.check("u@corp.example", { mx: false, intent: "signup" })).code).toBe(
    "CUSTOM_BLOCKED",
  );
  expect((await f.check("u@corp.example", { intent: "invite" })).code).toBe("NO_MX_RECORD");
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it("shares DNS results between engines with the same cache prefix", async () => {
  const requests = async (keyPrefix?: string) => {
    const fetcher = vi.fn(async () => Response.json({ Status: 3 }));
    const filter = createEmailFilter({ sources: [], fetch: fetcher, cache: { keyPrefix }, mx: true });
    expect((await filter.check("u@prefix.example")).code).toBe("NO_MX_RECORD");
    return fetcher.mock.calls.length;
  };
  expect(await requests()).toBe(1);
  expect(await requests()).toBe(0);
  expect(await requests("tenant")).toBe(1);
  expect(await requests("tenant")).toBe(0);
});
it("applies failureMode to missing slots and still honors known matches", async () => {
  const sources = [
    { type: "domains" as const, domains: ["bad.example"] },
    {
      type: "loader" as const,
      key: "no-source",
      load: async () => {
        throw new Error("offline");
      },
    },
  ];
  const closed = createEmailFilter({ sources, failureMode: "block" });
  expect((await closed.check("u@normal.example")).code).toBe("FILTER_UNAVAILABLE");
  expect((await closed.check("u@a.bad.example")).code).toBe("DISPOSABLE_EMAIL");
  expect((await createEmailFilter({ sources }).check("u@normal.example")).allowed).toBe(true);
});
it("uses the embedded standard artifact offline on the first check", async () => {
  const fetcher = vi.fn(async () => {
    throw new Error("offline");
  });
  const f = createEmailFilter({ fetch: fetcher, refresh: { mode: "manual" } });
  expect((await f.check("user@mailinator.com")).code).toBe("DISPOSABLE_EMAIL");
  expect(f.getStats()[0]).toMatchObject({ loadedFrom: "snapshot", available: true, kind: "bloom" });
  expect(fetcher).not.toHaveBeenCalled();
});

it("restricts the local part before list matching only when requested", async () => {
  const filter = createEmailFilter({
    sources: [],
    localPart: { alphanumericOnly: true },
    allowlist: ["alice@gmail.com", "example.org"],
  });
  for (const email of [
    "a.lice@gmail.com",
    "alice+1@googlemail.com",
    "john_doe@example.org",
    "john-doe@example.com",
    "o'neil@company.example",
  ]) {
    expect(await filter.check(email)).toMatchObject({
      allowed: false,
      code: "EMAIL_LOCAL_PART_NOT_ALLOWED",
      source: "localPart",
    });
  }
  expect((await filter.check("Alice42@sub.company-name.org")).allowed).toBe(true);
  expect((await filter.check("a..b@gmail.com")).code).toBe("INVALID_EMAIL_FORMAT");
  expect((await filter.explain("a.b@gmail.com")).steps.at(-1)).toEqual({
    step: "localPart",
    result: "deny",
  });
  const ordinary = createEmailFilter({ sources: [] });
  expect((await ordinary.check("a.b+tag@example.org")).allowed).toBe(true);
});
