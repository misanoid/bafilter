import { expect, it } from "vitest";
import { canonicalizeEmail } from "../src/index";
import {
  addressKeys,
  type Canonicalization,
  domainCandidates,
  normalizeDomain,
  parseEmail,
} from "../src/core/normalize";
it("validates the original name before IDNA and keeps the address suitable for exact comparisons", () => {
  for (const name of [
    "foo.com:443",
    "foo.com/path",
    "foo.com%2f",
    "foo.com?x",
    "foo.com#x",
    "bad_label.com",
    "foo..com",
    "-foo.com",
    "127.1",
    "127.0.0.1",
    "foo\n.com",
  ])
    expect(normalizeDomain(name)).toBeNull();
  expect(normalizeDomain("bücher.DE.")).toBe("xn--bcher-kva.de");
  expect(parseEmail(" USER+tag@BÜCHER.de. ")?.email).toBe("user+tag@xn--bcher-kva.de");
  expect(parseEmail("a..b@valid.example")).toBeNull();
  expect(normalizeDomain("[::1]", { allowIP: true })).toBe("[::1]");
  expect(normalizeDomain("localhost", { allowLocalhost: true })).toBe("localhost");
});

it("builds mailbox keys without applying blocklist defaults to other providers", () => {
  for (const email of ["user@gmail.com", " U.Ser+tag@gmail.com ", "us.er@googlemail.com"])
    expect(canonicalizeEmail(email)).toBe("user@gmail.com");
  expect(canonicalizeEmail("U.Ser+tag@BÜCHER.de")).toBe("u.ser+tag@xn--bcher-kva.de");
  expect(canonicalizeEmail("u.ser+tag@sub.gmail.com")).toBe("u.ser+tag@sub.gmail.com");
  expect(canonicalizeEmail("+tag@gmail.com")).toBe("+tag@gmail.com");
  expect(canonicalizeEmail("u.ser+tag@gmail.com", { gmailDots: false, plus: false })).toBe(
    "u.ser+tag@gmail.com",
  );
  expect(canonicalizeEmail("bad..address@gmail.com")).toBeNull();
  expect(canonicalizeEmail(null)).toBeNull();
});

function keys(email: string, list: "allowlist" | "blocklist", options?: Canonicalization) {
  const address = parseEmail(email);
  if (!address) throw new Error("expected valid");
  return addressKeys(address, list, options);
}

it("strips a tag for any blocked address but only for Gmail when allowing", () => {
  const tagged = "u.ser+t.ag@company.example";
  const bare = "u.ser@company.example";
  expect(keys(tagged, "allowlist")).toEqual([tagged]);
  expect(keys(tagged, "blocklist")).toEqual([tagged, bare]);
  for (const list of ["allowlist", "blocklist"] as const) {
    for (const domain of ["gmail.com", "googlemail.com"]) {
      const email = `u.ser+t.ag@${domain}`;
      const full = "user+t.ag@gmail.com";
      expect(keys(email, list)).toEqual([full, "user@gmail.com"]);
      expect(keys(email, list, { plus: false })).toEqual([full]);
      expect(keys(email, list, { plus: ["googlemail.com"] })).toEqual([full, "user@gmail.com"]);
      expect(keys(email, list, { plus: ["company.example"] })).toEqual([full]);
      expect(keys(email, list, { gmailDots: false })).toEqual([
        "u.ser+t.ag@gmail.com",
        "u.ser@gmail.com",
      ]);
    }
    expect(keys(tagged, list, { plus: true })).toEqual([tagged, bare]);
    expect(keys(tagged, list, { plus: false })).toEqual([tagged]);
    expect(keys(tagged, list, { plus: ["company.example"] })).toEqual([tagged, bare]);
    expect(keys(tagged, list, { plus: ["other.example"] })).toEqual([tagged]);
    // A leading plus is the mailbox itself, so there is always a name left to compare.
    expect(keys("+a+b@company.example", list, { plus: true })).toEqual(["+a+b@company.example"]);
    expect(keys("+@gmail.com", list)).toEqual(["+@gmail.com"]);
  }
});
it.each([
  ["a.shop.example.co.uk", ["a.shop.example.co.uk", "shop.example.co.uk", "example.co.uk"]],
  ["a.tenant.github.io", ["a.tenant.github.io", "tenant.github.io", "github.io"]],
  ["a.tenant.wild.ck", ["a.tenant.wild.ck", "tenant.wild.ck"]],
  ["a.www.ck", ["a.www.ck", "www.ck"]],
  ["example.unknown", ["example.unknown"]],
  ["co.uk", ["co.uk"]],
])("stops at the registrable domain for %s", (domain, expected) =>
  expect(domainCandidates(domain as string)).toEqual(expected),
);
