import { lstat } from "node:fs/promises";
import { rootLogger } from "../../logger";
import { digestAlgorithmOf, fileDigest } from "./model-file-integrity";

const log = rootLogger.child({ name: "cached-blob-check" });

/**
 * Whether a file in this node's cache may go to a peer. Results live in memory only: the cache itself is the
 * record, so after a restart, an eviction or a changed file the next request simply hashes it again.
 */
export type CachedBlobState =
  | { state: "verified"; size: number }
  | { state: "verifying"; bytes: number }
  | { state: "absent" };

type FileVersion = { size: number; mtimeMs: number; ino: number };
type Check = FileVersion & { hashed: number; valid?: boolean; done: Promise<void> };

const checks = new Map<string, Check>();

const keyOf = (blobPath: string, digest: string) => `${blobPath}\0${digest}`;

async function regularFile(blobPath: string): Promise<FileVersion | undefined> {
  const info = await lstat(blobPath).catch(() => undefined);
  return info?.isFile() ? { size: info.size, mtimeMs: info.mtimeMs, ino: info.ino } : undefined;
}

const sameVersion = (a: FileVersion | undefined, b: FileVersion) => a?.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;

function startCheck(blobPath: string, digest: string, version: FileVersion): Check {
  const key = keyOf(blobPath, digest);
  const check: Check = { ...version, hashed: 0, done: Promise.resolve() };
  const forget = () => {
    if (checks.get(key) === check) checks.delete(key);
  };
  check.done = fileDigest(blobPath, digestAlgorithmOf(digest)!, version.size, (bytes) => { check.hashed = bytes; }).then(
    async (actual) => {
      // A file replaced while it was being hashed is checked again on the next request.
      if (!sameVersion(await regularFile(blobPath), version)) return forget();
      check.valid = actual === digest;
      if (!check.valid) log.warn({ blobPath, digest }, "Cached model file does not match its digest, not sharing it");
    },
    forget,
  );
  checks.set(key, check);
  return check;
}

/** Waits up to waitMs for a check, so small files answer at once and large ones report hashing progress. */
export async function cachedBlobState(blobPath: string, digest: string, waitMs = 1_000): Promise<CachedBlobState> {
  const key = keyOf(blobPath, digest);
  const version = digestAlgorithmOf(digest) ? await regularFile(blobPath) : undefined;
  if (!version) {
    checks.delete(key);
    return { state: "absent" };
  }
  let check = checks.get(key);
  if (!check || !sameVersion(check, version)) check = startCheck(blobPath, digest, version);
  if (check.valid === undefined) await Promise.race([check.done, Bun.sleep(waitMs)]);
  if (check.valid === undefined) return { state: "verifying", bytes: check.hashed };
  return check.valid ? { state: "verified", size: check.size } : { state: "absent" };
}

/** The downloader has just hashed this file, so peers need not wait for it to be hashed again. */
export async function rememberVerifiedBlob(blobPath: string, digest: string): Promise<void> {
  const version = await regularFile(blobPath);
  if (!version || !digestAlgorithmOf(digest)) return;
  checks.set(keyOf(blobPath, digest), { ...version, hashed: version.size, valid: true, done: Promise.resolve() });
}
