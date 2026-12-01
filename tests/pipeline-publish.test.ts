import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { applyRetention, RETENTION_MS } from "../scripts/retention.js";

const script = fileURLToPath(new URL("../scripts/publish-filters.sh", import.meta.url));
const day = 86_400_000;
const start = 1_800_000_000_000;
const digest = (char: string) => char.repeat(64);
const bin = (char: string) => `v1-n1/standard/${digest(char)}.bin`;

let root: string;
let remote: string;
let repo: string;
let env: NodeJS.ProcessEnv;
let worktrees: number;

// No inherited variable may point git at this repository, the user's config or a real remote.
function run(cwd: string, command: string, args: string[]) {
  return spawnSync(command, args, { cwd, env, encoding: "utf8" });
}
function git(cwd: string, ...args: string[]) {
  const result = run(cwd, "git", args);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}
async function write(dir: string, file: string, text: string) {
  await mkdir(dirname(join(dir, file)), { recursive: true });
  await writeFile(join(dir, file), text);
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "bafilter-publish-")));
  env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: dirname(root),
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.test",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.test",
  };
  worktrees = 0;
  remote = join(root, "remote.git");
  repo = join(root, "repo");
  git(root, "init", "--bare", "--initial-branch=main", remote);
  git(root, "init", "--initial-branch=main", repo);
  git(repo, "remote", "add", "origin", remote);
  await write(repo, "README.md", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "Initial");
  git(repo, "push", "origin", "main");
  await hook('while read -r old new ref; do echo "$new" >> "$GIT_DIR/published"; done');
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function hook(body: string) {
  const file = join(remote, "hooks/post-receive");
  await write(remote, "hooks/post-receive", `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
}

/** The same steps as build-filters.yml, starting from a fresh fetch of all branches. */
function checkout() {
  git(repo, "fetch", "--prune", "origin", "+refs/heads/*:refs/remotes/origin/*");
  const out = join(root, `out${worktrees++}`);
  if (run(repo, "git", ["show-ref", "--verify", "--quiet", "refs/remotes/origin/filters"]).status === 0)
    git(repo, "worktree", "add", "--detach", out, "refs/remotes/origin/filters");
  else git(repo, "worktree", "add", "--orphan", "-b", "filters", out);
  return out;
}
async function build(out: string, char: string, now: number, builder = "builder 1") {
  const manifest = { standard: { sha256: digest(char) } };
  await write(out, bin(char), `filter ${char}`);
  await write(out, "v1-n1/manifest.json", JSON.stringify(manifest));
  await applyRetention(join(out, "v1-n1"), manifest, now);
  await write(out, "v1-n1/builder.sha", builder);
  await write(out, "filters/NOTICE", "notice");
}
const publish = (out: string) => run(root, "bash", [script, out]);
function publishOk(out: string) {
  const result = publish(out);
  expect(result.status, result.stderr).toBe(0);
}
const tip = () => git(remote, "rev-parse", "--verify", "refs/heads/filters");
const files = (commit: string) => git(remote, "ls-tree", "-r", "--name-only", commit).split("\n");
const show = (commit: string, file: string) => git(remote, "show", `${commit}:${file}`);

/** Checks every state that the remote branch has ever had, and returns them in order. */
async function published() {
  const log = join(remote, "published");
  const commits = existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n") : [];
  for (const commit of commits) {
    expect(git(remote, "rev-list", "--count", commit)).toBe("1");
    const present = files(commit);
    for (const file of present.filter((name) => name.endsWith("/manifest.json"))) {
      const manifest = JSON.parse(show(commit, file)) as Record<string, { sha256: string }>;
      for (const [preset, { sha256 }] of Object.entries(manifest))
        expect(present).toContain(`${dirname(file)}/${preset}/${sha256}.bin`);
    }
  }
  return commits;
}

it("publishes files before manifests, keeps one commit and deletes expired files", async () => {
  let out = checkout();
  await build(out, "a", start);
  publishOk(out);
  let commits = await published();
  expect(commits).toHaveLength(2);
  expect(files(commits[0])).toEqual(["filters/NOTICE", bin("a")]);
  expect(tip()).toBe(commits[1]);
  expect(files(tip())).toEqual([
    "filters/NOTICE",
    "v1-n1/builder.sha",
    "v1-n1/manifest.json",
    "v1-n1/retention.json",
    bin("a"),
  ]);

  // A build that changes nothing does not push.
  out = checkout();
  expect(git(out, "rev-parse", "HEAD")).toBe(commits[1]);
  await build(out, "a", start + day);
  publishOk(out);
  expect(await published()).toEqual(commits);

  // An update shows the new file next to the old manifest first, and keeps the superseded file.
  out = checkout();
  await build(out, "b", start + 2 * day);
  publishOk(out);
  commits = await published();
  expect(commits).toHaveLength(4);
  expect(show(commits[2], "v1-n1/manifest.json")).toContain(digest("a"));
  expect(files(commits[2])).toEqual(expect.arrayContaining([bin("a"), bin("b")]));
  expect(show(tip(), "v1-n1/manifest.json")).toContain(digest("b"));
  expect(files(tip())).toContain(bin("a"));

  // The superseded file expires in the same run that brings another update.
  out = checkout();
  await build(out, "c", start + 2 * day + RETENTION_MS);
  expect(existsSync(join(out, bin("a")))).toBe(false);
  publishOk(out);
  commits = await published();
  expect(commits).toHaveLength(6);
  expect(files(commits[4])).toEqual(expect.arrayContaining([bin("a"), bin("b"), bin("c")]));
  expect(JSON.parse(show(tip(), "v1-n1/retention.json"))).toEqual({
    [`standard/${digest("b")}.bin`]: start + 2 * day + RETENTION_MS,
  });
  expect(files(tip())).not.toContain(bin("a"));
  expect(files(tip())).toEqual(expect.arrayContaining([bin("b"), bin("c")]));

  // A run that only deletes needs a single push.
  out = checkout();
  await build(out, "c", start + 2 * day + 2 * RETENTION_MS);
  publishOk(out);
  expect(await published()).toHaveLength(7);
  expect(files(tip()).filter((file) => file.endsWith(".bin"))).toEqual([bin("c")]);
  expect(git(remote, "rev-parse", "main")).toBe(git(repo, "rev-parse", "main"));
});

it("keeps other lines and squashes a manual commit that retires one", async () => {
  let out = checkout();
  await build(out, "a", start);
  await write(out, `v0-n1/strict/${digest("e")}.bin`, "old line");
  await write(out, "v0-n1/manifest.json", JSON.stringify({ strict: { sha256: digest("e") } }));
  await write(out, "v0-n1/builder.sha", "builder 0");
  publishOk(out);

  out = checkout();
  git(out, "rm", "v0-n1/builder.sha");
  git(out, "commit", "-m", "Retire v0-n1");
  git(out, "push", "origin", "HEAD:refs/heads/filters");
  await writeFile(join(remote, "published"), "");

  out = checkout();
  await build(out, "b", start + day);
  publishOk(out);
  const commits = await published();
  expect(commits).toHaveLength(2);
  expect(files(tip())).not.toContain("v0-n1/builder.sha");
  expect(files(tip())).toContain(`v0-n1/strict/${digest("e")}.bin`);
});

it("does not overwrite a branch that moved after it was checked out", async () => {
  const first = checkout();
  const lateFirst = join(root, "late");
  git(repo, "worktree", "add", "--orphan", "-b", "late", lateFirst);
  await build(first, "a", start);
  publishOk(first);

  // The first publication requires that the branch does not exist.
  const winner = tip();
  await build(lateFirst, "b", start);
  expect(publish(lateFirst).status).not.toBe(0);
  expect(tip()).toBe(winner);

  const stale = checkout();
  const current = checkout();
  await build(current, "c", start + day);
  publishOk(current);
  const updated = tip();
  await build(stale, "d", start + day);
  expect(publish(stale).status).not.toBe(0);
  expect(tip()).toBe(updated);

  // Deletions alone use the same lease.
  const staleDeletion = checkout();
  const next = checkout();
  await build(next, "d", start + 2 * day);
  publishOk(next);
  await build(staleDeletion, "c", start + day + RETENTION_MS);
  expect(existsSync(join(staleDeletion, bin("a")))).toBe(false);
  const beforeDeletion = tip();
  expect(publish(staleDeletion).status).not.toBe(0);
  expect(tip()).toBe(beforeDeletion);
  await published();
});

it("does not overwrite a branch that moved between its two pushes", async () => {
  let out = checkout();
  await build(out, "a", start);
  publishOk(out);

  const other = git(remote, "rev-parse", "main");
  await hook(`git update-ref refs/heads/filters ${other}`);
  out = checkout();
  await build(out, "b", start + day);
  expect(publish(out).status).not.toBe(0);
  expect(tip()).toBe(other);
});

it("leaves a complete state when the second push fails, and the next run recovers", async () => {
  let out = checkout();
  await build(out, "a", start);
  publishOk(out);
  // Reject the second push only.
  await write(
    remote,
    "hooks/pre-receive",
    '#!/bin/sh\n[ ! -e "$GIT_DIR/seen" ] || exit 1\ntouch "$GIT_DIR/seen"\n',
  );
  await chmod(join(remote, "hooks/pre-receive"), 0o755);
  out = checkout();
  await build(out, "b", start + day);
  expect(publish(out).status).not.toBe(0);
  expect(show(tip(), "v1-n1/manifest.json")).toContain(digest("a"));
  expect(files(tip())).toContain(bin("b"));

  await rm(join(remote, "hooks/pre-receive"));
  out = checkout();
  await build(out, "c", start + 2 * day);
  publishOk(out);
  await published();
  expect(Object.keys(JSON.parse(show(tip(), "v1-n1/retention.json")))).toEqual([
    `standard/${digest("a")}.bin`,
    `standard/${digest("b")}.bin`,
  ]);
});

it("refuses a directory that only lies inside another repository", async () => {
  const inside = join(repo, "filter-artifacts");
  await build(inside, "a", start);
  const result = publish(inside);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Not the root of a git worktree");
  expect(git(repo, "status", "--porcelain")).toBe("?? filter-artifacts/");
  expect(await published()).toEqual([]);
});
