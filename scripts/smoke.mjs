import assert from "node:assert/strict";
import { canonicalizeEmail, createEmailFilter, emailFilter } from "../dist/index.mjs";
import { emailFilterClient } from "../dist/client.mjs";
import { buildFilter } from "../dist/build.mjs";
import { BloomFilter } from "../dist/bloom/index.mjs";
assert.equal(canonicalizeEmail("U.ser+tag@googlemail.com"), "user@gmail.com");
const bytes = buildFilter(["bad.example"]);
const filter = createEmailFilter({
  sources: { type: "loader", key: "smoke", load: async () => bytes },
});
assert.equal((await filter.check("one@sub.bad.example")).code, "DISPOSABLE_EMAIL");
assert.equal((await filter.check("one@outside.example")).allowed, true);
assert.equal(emailFilter({ engine: filter }).id, emailFilterClient().id);
assert.equal(typeof BloomFilter.deserialize, "function");
