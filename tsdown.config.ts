import { defineConfig } from "tsdown";
export default defineConfig({
  entry: {
    index: "src/index.ts",
    client: "src/client.ts",
    "bloom/index": "src/bloom/index.ts",
    build: "src/build.ts",
    cli: "src/cli.ts",
  },
  deps: { neverBundle: [/^node:/] },
  format: "esm",
  platform: "neutral",
  target: "es2022",
  dts: true,
  clean: true,
  outExtensions: () => ({ js: ".mjs", dts: ".d.mts" }),
});
