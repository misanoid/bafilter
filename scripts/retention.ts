import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Clients holding a CDN-cached older manifest still need the .bin files it names.
export const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

/** Superseded files, as "<preset>/<sha256>.bin", with the time they stopped being referenced. */
export type Retention = Record<string, number>;

export function planRetention(
  files: Iterable<string>,
  referenced: ReadonlySet<string>,
  previous: Retention,
  now: number,
) {
  const retention: Retention = {};
  const remove: string[] = [];
  for (const file of [...files].sort()) {
    if (referenced.has(file)) continue;
    const recorded = previous[file];
    // A missing, malformed or future timestamp restarts the period instead of deleting early.
    const since = Number.isSafeInteger(recorded) && recorded <= now ? recorded : now;
    if (now - since >= RETENTION_MS) remove.push(file);
    else retention[file] = since;
  }
  return { retention, remove };
}

/** Call after writing the new manifest: an interrupted run must never lose a file it still names. */
export async function applyRetention(
  line: string,
  manifest: Record<string, { sha256: string }>,
  now: number,
) {
  const recordFile = join(line, "retention.json");
  let previous: Retention = {};
  try {
    previous = JSON.parse(await readFile(recordFile, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const files = (await readdir(line, { recursive: true })).filter((file) =>
    /^[^/]+\/[0-9a-f]{64}\.bin$/.test(file),
  );
  const referenced = new Set(
    Object.entries(manifest).map(([preset, { sha256 }]) => `${preset}/${sha256}.bin`),
  );
  const { retention, remove } = planRetention(files, referenced, previous, now);
  await writeFile(recordFile, `${JSON.stringify(retention, null, 2)}\n`);
  for (const file of remove) await rm(join(line, file));
  return { retention, remove };
}
