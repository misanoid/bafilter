import { readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import assert from "node:assert/strict";
const files = await readdir("dist", { recursive: true });
let total = 0;
for (const f of files.filter((name) => name.endsWith(".mjs")))
  total += (await stat(resolve("dist", f))).size;
assert(total < 600_000, "Published JavaScript exceeds 600 kB");
const client = (await stat("dist/client.mjs")).size;
assert(client < 4000, "Client entry exceeds 4 kB");
console.log({ javascriptBytes: total, clientEntryBytes: client });
