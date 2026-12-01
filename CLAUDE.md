# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`@misanoid/bafilter` — a server-side Better Auth plugin (plugin id `email-filter`) for disposable-email and custom address policies, plus the standalone engine, a Bloom-filter artifact format, a CLI, and the pipeline that publishes the hosted filter files. ESM only, Node 24+, pnpm. `README.md` is the only user documentation and specifies behavior precisely (check order, defaults, error codes, timeouts); a behavior change needs the matching README edit.

## Commands

```sh
pnpm install --frozen-lockfile
pnpm lint            # biome lint + format check (no import sorting)
pnpm format          # apply Biome formatting
pnpm typecheck       # tsc over src, tests, scripts, *.config.ts
pnpm test            # Node suite (tests/*.test.ts), ~12 s
pnpm test:workers    # tests/workers/** inside workerd (vitest-pool-workers)
pnpm build           # tsdown -> dist/
pnpm test:package    # publint + attw; needs dist/
pnpm test:size       # dist JS < 600 kB, dist/client.mjs < 4 kB; needs dist/
node scripts/smoke.mjs   # also run with bun / deno in CI; needs dist/
pnpm bench
```

Single test file or test name:

```sh
pnpm exec vitest run tests/engine.test.ts
pnpm exec vitest run tests/normalize.test.ts -t "strips a tag"
pnpm exec vitest run --config vitest.workers.config.ts tests/workers/store.test.ts
```

CI (`.github/workflows/ci.yml`) runs the list above in that order, then a matrix against Better Auth `1.6.0`, latest 1.6, latest 1.7 and the 1.8 beta. Each matrix job reinstalls the peer, then runs `pnpm typecheck`, `tests/better-auth.test.ts`, the build, and a strict typecheck of the published types:

```sh
pnpm exec tsc --noEmit --strict --skipLibCheck --target ES2022 --module NodeNext test-package/better-auth.mts
```

`test-package/better-auth.mts` imports the package by name (resolved to `dist/`), and its `@ts-expect-error` lines pin the public type inference. Better Auth versions differ in observable behavior (e.g. the OAuth error redirect shape), so plugin changes must hold across the whole peer range, not just the pinned devDependency.

Formatting is enforced by `pnpm lint` for TypeScript, JSON, YAML and Markdown alike (2 spaces, 104 columns), so run `pnpm format` after editing any of them. Both scripts pin `--config-path=biome.json`, because a `BIOME_CONFIG_PATH` in the environment otherwise replaces the repo config, including its `dist` exclusion and formatter settings. Pass the same flag when calling `biome` directly. Import sorting is deliberately off (`--assist-enabled=false`); a plain `biome check --write` would reorder imports in a dozen files.

## Architecture

Five build entries (`tsdown.config.ts`, `platform: "neutral"`): `.` (`src/index.ts`), `./client`, `./bloom`, `./build`, and the `bafilter` bin (`src/cli.ts`).

- Everything except `src/cli.ts` and `scripts/` must stay runtime-neutral (Workers, Bun, Deno, Node): Web APIs only (`fetch`, `crypto.subtle`, `atob`), no `node:` imports.
- `src/client.ts` may only `import type` from the server side. It carries no blocklist and has a 4 kB budget.

Layers, bottom up:

1. **`src/artifact.ts`** — the BAEF binary format: 48-byte header, then either exact names (up to `EXACT_LIMIT` = 1024 domains) or a Bloom bitset plus an "exceptions" name list, closed by a CRC32. `src/bloom/hash.ts` supplies the bit positions. `artifactLine` (`"v1-n1"` = format + normalizer version) names the directory on the `filters` branch and is part of every cache/state key. Published files and the embedded snapshot depend on the header layout, the hash and `normalizeDomain` staying byte-compatible; an incompatible change means a new artifact line, not an edit in place.
2. **`src/core/domain.ts`, `normalize.ts`** — `normalizeDomain`, `parseEmail`, and `domainCandidates`, which returns a domain and its parents down to the registrable domain. Subdomain matching everywhere (filters, allowlist, blocklist) works by testing each candidate. The boundary comes from the ICANN section of the PSL only, so private suffixes such as `github.io` remain ordinary, blockable domains.
3. **`src/core/loader.ts`** — turns a `Source` (preset, `filter`/`list` URL, static `domains`, custom `loader`) into validated `Loaded` data. Presets fetch `<base>/<artifactLine>/manifest.json`, then the content-addressed `<preset>/<sha256>.bin` from any mirror. Text lists are built into an artifact at runtime.
4. **`src/core/store.ts`** — refresh, caching and acceptance; the most delicate file. Read its comments before changing it.
   - Slot state lives in a module-level LRU keyed by a digest of the artifact line, source identity and effective limits, prefixed with `cache.keyPrefix` — never by object identity, because edge apps recreate `betterAuth()` on every request. Any new option that changes which data a slot may accept has to enter that key.
   - `install()` is the single gate for replacing accepted data (revision monotonicity, snapshot age, shrink ratio, ordering of concurrent loads).
   - `run()` has three modes (`refresh`, `auto`, `cache`) and three phases (cache read, source load, cache write), with separate backoffs for source and cache.
   - In workerd one request cannot await another request's promise, so in-flight loads are shared only outside workerd (`isWorkerd()`); there a `state.loading` marker is used and only resolved values are memoized.
   - `standard` is seeded from the embedded snapshot. `strict` uses the snapshot only to confirm matches while it has no artifact of its own, and still counts as unavailable.
5. **`src/core/cache.ts`** — external cache layout: content-addressed chunks are written before the pointer; values carry a `baf:` prefix.
6. **`src/core/engine.ts`** — `createEmailFilter`. `evaluate()` is the one ordered pipeline (syntax, plus, allowlist, blocklist, TLD, free, trusted, disposable, MX, custom) behind both `check` and `explain`. Configuration is validated eagerly and throws at construction. `blockFreeProviders.source` creates a second store. MX results (`doh-mx.ts`) are cached per process in a module-level LRU.
7. **`src/plugin/server.ts`, `endpoints.ts`** — the Better Auth plugin. Enforcement happens at two stages that share `enforce()`: a `hooks.before` middleware on the route map from `resolveEndpoints`, and `databaseHooks.user.create/update.before` installed in `init` (this is what covers OAuth/SSO writes). `onBlocked` is deduplicated per auth context so an address denied at both stages reports once. `emailFilter<const O>` is generic so that `checkEndpoint` shows up in the inferred endpoint types.

## Generated data

`src/data/public-suffixes.ts` and `src/data/standard-snapshot.ts` are generated and excluded from Biome; never edit them by hand.

- PSL: `node scripts/update-psl.mjs`, then update the revision link in `filters/NOTICE` (`tests/notices.test.ts` fails until both agree).
- Snapshot: `pnpm build:snapshot` reads `filter-artifacts/<artifactLine>/` (gitignored; produced by `pnpm build:filters` or a checkout of the `filters` branch) and verifies it against the manifest.

## Filter pipeline and release

- `filters/sources.json` defines the upstream lists and which ones each preset contains; `filters/overrides.json` holds manual includes/excludes. A new source also needs a `filters/NOTICE` entry and a license text in `filters/licenses/` named with its preset prefix — `tests/notices.test.ts` enforces this.
- `pnpm build:filters [dir]` needs network access, `curl` and `unzip`. It downloads the sources and the Tranco top-1M, builds each preset, and audits it: every Tranco candidate must match exactly as the plain name set would, with Bloom false positives recorded as exceptions.
- `.github/workflows/build-filters.yml` runs daily, rebuilds every artifact line that still has a `builder.sha` using that line's pinned commit, and publishes only from `main` through `scripts/publish-filters.sh`: the `filters` branch is replaced by a single parentless commit, `.bin` files are pushed before manifests, and superseded files are kept 14 days (`scripts/retention.ts`).
- Releases use Changesets (`pnpm changeset`). `release.yml` checks out the `filters` branch into `filter-artifacts/`, and `pnpm release` regenerates the snapshot before building, testing and publishing.

## Tests

- Store and MX state are process-global, so tests isolate themselves with a unique `cache.keyPrefix` or loader key (`crypto.randomUUID()`); do the same in new tests.
- Plugin tests (`tests/better-auth.test.ts`) use the in-memory adapter with `sources: []` and an explicit blocklist, so they never touch the network.
- `tests/pipeline-*.test.ts` execute the scripts for real (the publish test drives git in a sandboxed temp repo); `tests/cli.test.ts` runs `src/cli.ts` through tsx.
- `tests/workers/entry.ts` is the Worker under test; each request there constructs its own store, which is what the workerd-specific paths in `store.ts` exist for.
