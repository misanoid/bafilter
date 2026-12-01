import assert from "node:assert/strict";
import { createEmailFilter, emailFilter } from "../dist/index.mjs";
import { emailFilterClient } from "../dist/client.mjs";
import { buildFilter } from "../dist/build.mjs";
import { BloomFilter } from "../dist/bloom/index.mjs";
const bytes = buildFilter(["bad.example"]);
const filter = createEmailFilter({
  sources: { type: "loader", key: "smoke", load: async () => bytes },
});
assert.equal((await filter.check("one@sub.bad.example")).code, "DISPOSABLE_EMAIL");
assert.equal((await filter.check("one@outside.example")).allowed, true);
assert.equal(emailFilter({ engine: filter }).id, emailFilterClient().id);
assert.equal(typeof BloomFilter.deserialize, "function");
