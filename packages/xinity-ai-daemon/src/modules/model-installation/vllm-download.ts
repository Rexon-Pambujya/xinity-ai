import { config } from "../../config";
import { rootLogger } from "../../logger";
import { mkdir, open, readdir, readFile, rename, stat, symlink, unlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { buildRules, selectFiles } from "./file-filter";
import { blobSize, matchesModelFile } from "./model-file-integrity";
import { modelFileManifest, type HfTreeEntry, type IdentifiedModelFile, type ModelFile } from "./model-file-manifest";
import { ensureCacheSpace, getDirSize } from "./cache-eviction";
import { rememberVerifiedBlob } from "./cached-blob-check";

const log = rootLogger.child({ name: "vllm-download" });

export function hfUrl(pathname: string): string {
  return `${config.hfEndpoint.replace(/\/+$/, "")}${pathname}`;
}

function authHeaders(): Record<string, string> {
  const hfToken = config.vllm.hfToken();
  return hfToken ? { Authorization: `Bearer ${hfToken}` } : {};
}

function cleanEtag(raw: string): string {
  return raw.replace(/^W\//, "").replace(/"/g, "");
}

function sumFileSizes(files: readonly ModelFile[]): number {
  return files.reduce((sum, file) => sum + file.size, 0);
}

async function hfFetch(url: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, { ...init, headers: { ...authHeaders(), ...init?.headers } });
  if (!res.ok && res.status !== 206 && res.status !== 416) {
    const body = await res.text().catch(() => "");
    throw new Error(`${res.status} ${res.statusText}. ${body}. URL: ${url}`);
  }
  return res;
}

async function hfFetchJson<T>(url: string, stallMs: number): Promise<T> {
  return withinStall(stallMs, async (signal) => (await hfFetch(url, { signal })).json() as Promise<T>);
}

const DEFAULT_STALL_MS = 60_000;

/**
 * Downloads model files into the HuggingFace cache directory, writing the
 * standard blob/snapshot/ref layout that vllm reads on startup. Supports
 * resuming partial downloads via Range headers and .incomplete files.
 */
export async function downloadModel(
  model: string,
  onProgress: (progress: number) => Promise<void>,
  userPatterns: readonly string[] = [],
  { stallMs = DEFAULT_STALL_MS, source, revision }: { stallMs?: number; source?: FileSource; revision?: string } = {},
): Promise<void> {
  const repoDir = cachedRepoDir(model);
  const blobsDir = path.join(repoDir, "blobs");

  await mkdir(blobsDir, { recursive: true });

  const { files: allFiles, commitHash } = await listRepoFiles(model, stallMs, revision);
  const { rules, mode } = buildRules(allFiles, userPatterns);
  const files = selectFiles(allFiles, rules);
  const totalBytes = sumFileSizes(files);
  const droppedFiles = allFiles.length - files.length;
  const droppedBytes = sumFileSizes(allFiles) - totalBytes;
  log.info(
    { model, fileCount: files.length, totalBytes, commitHash, mode, droppedFiles, droppedBytes },
    "Starting model download",
  );

  if (files.length === 0) {
    await onProgress(1);
    return;
  }

  const alreadyCachedBytes = await getDirSize(repoDir);
  const requiredBytes = Math.max(0, totalBytes - alreadyCachedBytes);
  const eviction = await ensureCacheSpace({ requiredBytes, reservedModel: model });
  if (eviction.evicted.length > 0) {
    log.info(
      { model, evicted: eviction.evicted, freeBefore: eviction.freeBefore, freeAfter: eviction.freeAfter },
      "Evicted stale cache to make room for download",
    );
  }

  const snapshotDir = path.join(repoDir, "snapshots", commitHash);
  await mkdir(snapshotDir, { recursive: true });

  let completedBytes = 0;

  for (const file of files) {
    let streamedBytes = 0;
    await downloadFileToCache(file, blobsDir, snapshotDir, { stallMs, source }, async (bytes) => {
      // Retries can start over. Only report completion after verification and linking.
      if (bytes <= streamedBytes || bytes >= file.size) return;
      streamedBytes = bytes;
      return onProgress((completedBytes + streamedBytes) / totalBytes);
    });

    completedBytes += file.size;
    if (completedBytes < totalBytes) await onProgress(completedBytes / totalBytes);
  }

  if (revision === undefined) {
    const refsDir = path.join(repoDir, "refs");
    await mkdir(refsDir, { recursive: true });
    await writeFile(path.join(refsDir, "main"), commitHash);
  }
  await onProgress(1);
  log.info({ model }, "Model download complete");
}

export function cachedRepoDir(model: string): string {
  return path.join(config.vllm.hfCacheDir, "hub", `models--${model.replace("/", "--")}`);
}

const WEIGHT_FILE = /\.(safetensors|bin|pth?)$/;

export async function largestWeightFileBytes(model: string, revision?: string): Promise<number> {
  const listed = await listRepoFiles(model, DEFAULT_STALL_MS, revision).then(({ files }) => files, () => undefined);
  if (listed) {
    return Math.max(0, ...listed.filter((file) => WEIGHT_FILE.test(file.path)).map((file) => file.size));
  }
  const repoDir = cachedRepoDir(model);
  const commitHash = revision ?? await readFile(path.join(repoDir, "refs", "main"), "utf8").catch(() => "");
  const snapshotDir = path.join(repoDir, "snapshots", commitHash.trim());
  const files = commitHash ? await readdir(snapshotDir, { recursive: true }).catch(() => []) : [];
  const sizes = await Promise.all(files.filter((file) => WEIGHT_FILE.test(file)).map((file) => getFileSize(path.join(snapshotDir, file))));
  return Math.max(0, ...sizes);
}

async function linkSnapshot(snapshotDir: string, filePath: string, blobPath: string): Promise<void> {
  const snapshotPath = path.join(snapshotDir, filePath);
  const parentDir = path.dirname(snapshotPath);
  await mkdir(parentDir, { recursive: true });
  await unlink(snapshotPath).catch(() => { /* no existing link */ });
  await symlink(path.relative(parentDir, blobPath), snapshotPath);
}

async function listRepoFiles(model: string, stallMs: number, revision?: string): Promise<{ files: ModelFile[]; commitHash: string }> {
  const commitHash = revision ?? (await hfFetchJson<{ sha: string }>(hfUrl(`/api/models/${model}`), stallMs)).sha;

  const entries = await hfFetchJson<HfTreeEntry[]>(
    hfUrl(`/api/models/${model}/tree/${commitHash}?recursive=true`),
    stallMs,
  );

  return {
    commitHash,
    files: modelFileManifest(model, commitHash, entries),
  };
}

// Installations may share a cache key and hence the same .incomplete file. Each waiter
// rechecks the blob against its own manifest, even when the previous writer failed.
const blobWrites = new Map<string, Promise<void>>();

async function withBlobLock(blobPath: string, write: () => Promise<void>): Promise<void> {
  const previous = blobWrites.get(blobPath) ?? Promise.resolve();
  const current = previous.then(write, write);
  blobWrites.set(blobPath, current);
  try {
    await current;
  } finally {
    if (blobWrites.get(blobPath) === current) blobWrites.delete(blobPath);
  }
}

async function downloadFileToCache(
  file: ModelFile,
  blobsDir: string,
  snapshotDir: string,
  { stallMs, source }: { stallMs: number; source?: FileSource },
  onBytes: (bytes: number) => Promise<void>,
): Promise<void> {
  const { repository: model, revision, path: filePath } = file;
  const resolveUrl = hfUrl(`/${model}/resolve/${revision}/${filePath}`);

  // Resolve etag (blob filename) via HEAD, preferring x-linked-etag
  const headRes = await withinStall(stallMs, (signal) => hfFetch(resolveUrl, { method: "HEAD", redirect: "follow", signal }));
  const rawEtag = headRes.headers.get("x-linked-etag") ?? headRes.headers.get("etag");
  if (!rawEtag) throw new Error(`No etag returned for ${filePath}`);

  const etag = cleanEtag(rawEtag);
  if (!etag || etag === "." || etag === ".." || /[\\/:]/.test(etag) || etag.endsWith(".incomplete")) {
    throw new Error(`Invalid cache key for ${filePath}`);
  }
  const blobPath = path.join(blobsDir, etag);
  await withBlobLock(blobPath, async () => {
    await ensureBlob(file, blobPath, resolveUrl, { etag, stallMs, source, onBytes });
    await linkSnapshot(snapshotDir, filePath, blobPath);
  });
}

async function ensureBlob(
  file: ModelFile,
  blobPath: string,
  resolveUrl: string,
  { etag, stallMs, source, onBytes }: { etag: string; stallMs: number; source?: FileSource; onBytes: FileRequest["onBytes"] },
): Promise<void> {
  const { repository: model, path: filePath, size: expectedSize } = file;
  const verified = async () => {
    if (file.digest !== null) await rememberVerifiedBlob(blobPath, file.digest);
  };
  if (await blobSize(blobPath) !== undefined) {
    if (await matchesModelFile(blobPath, file)) return verified();
    log.warn({ model, filePath }, "Discarding corrupt cached model file");
    await unlink(blobPath);
  }

  const incompletePath = `${blobPath}.incomplete`;
  const promote = async () => {
    if (!(await matchesModelFile(incompletePath, file))) {
      await unlink(incompletePath);
      return false;
    }
    await rename(incompletePath, blobPath);
    await verified();
    return true;
  };

  if (await blobSize(incompletePath) === expectedSize && await promote()) return;
  if (source && file.digest !== null && (await source.fetch({ file, etag, incompletePath, stallMs, onBytes }))) {
    if (await promote()) return;
    log.warn({ model, filePath, peer: source.name }, "Peer file failed verification, downloading from Hugging Face");
  }

  let attemptsWithoutBytes = 0;
  let verificationFailures = 0;
  for (;;) {
    const existingBytes = await getFileSize(incompletePath);
    const outcome = await streamResumed(incompletePath, stallMs, onBytes, (fromByte, signal) => fetchBlobFrom(resolveUrl, fromByte, signal));
    if (outcome instanceof Response) {
      throw new Error(`No response body for ${filePath}`);
    }
    // Short reads can resume. A complete but corrupt file needs a clean retry.
    const bytes = await blobSize(incompletePath) ?? 0;
    if (bytes >= expectedSize && (bytes > 0 || outcome === "written")) {
      if (await promote()) return;
      if (++verificationFailures >= 2) throw new Error(`Model file ${filePath} failed verification twice`);
      log.warn({ model, filePath }, "Model file failed verification, retrying from scratch");
      continue;
    }
    attemptsWithoutBytes = bytes > existingBytes ? 0 : attemptsWithoutBytes + 1;
    if (attemptsWithoutBytes >= ATTEMPTS_WITHOUT_PROGRESS) {
      throw new Error(`Download of ${filePath} got no new data in ${ATTEMPTS_WITHOUT_PROGRESS} attempts in a row`);
    }
    log.warn({ model, filePath, outcome, bytes, expectedSize }, "Download interrupted, resuming");
  }
}

export type FileRequest = { file: IdentifiedModelFile; etag: string; incompletePath: string; stallMs: number; onBytes: (bytes: number) => Promise<void> };

// True means the source finished writing. The downloader verifies the bytes before promotion.
export type FileSource = { name: string; fetch: (request: FileRequest) => Promise<boolean> };

const ATTEMPTS_WITHOUT_PROGRESS = 5;

function stallWatchdog(stallMs: number) {
  const controller = new AbortController();
  const expire = () => controller.abort(new Error(`Nothing received for ${stallMs / 1000}s`));
  const expired = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }));
  expired.catch(() => {});
  let timer = setTimeout(expire, stallMs);
  return {
    signal: controller.signal,
    // A pending fetch or body read is not guaranteed to settle on abort, so every wait races the expiry itself.
    bound: <T>(promise: Promise<T>): Promise<T> => {
      promise.catch(() => {});
      return Promise.race([promise, expired]);
    },
    reset: () => {
      clearTimeout(timer);
      timer = setTimeout(expire, stallMs);
    },
    stop: () => clearTimeout(timer),
  };
}

type StallWatchdog = ReturnType<typeof stallWatchdog>;

async function withinStall<T>(stallMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stall = stallWatchdog(stallMs);
  try {
    return await stall.bound(run(stall.signal));
  } finally {
    stall.stop();
  }
}

// A range the server cannot serve starts the file over, which a 200 answer then overwrites.
async function fetchBlobFrom(resolveUrl: string, fromByte: number, signal: AbortSignal): Promise<Response> {
  const response = await hfFetch(resolveUrl, {
    headers: fromByte > 0 ? { Range: `bytes=${fromByte}-` } : {},
    redirect: "follow",
    signal,
  });
  if (response.status !== 416) {
    return response;
  }
  await response.body?.cancel();
  return hfFetch(resolveUrl, { redirect: "follow", signal });
}

// Asks for the bytes after what incompletePath holds and appends them, or writes the file anew when the
// answer is the whole file. An answer without a body to write is handed back unread. "written" means the body
// ended, which a connection closed early does too.
export async function streamResumed(
  incompletePath: string,
  stallMs: number,
  onBytes: (bytes: number) => Promise<void>,
  request: (fromByte: number, signal: AbortSignal) => Promise<Response>,
): Promise<"written" | "interrupted" | Response> {
  const existingBytes = await getFileSize(incompletePath);
  const stall = stallWatchdog(stallMs);
  try {
    const response = await stall.bound(request(existingBytes, stall.signal));
    if (!response.ok || !response.body) {
      return response;
    }
    const append = existingBytes > 0 && response.status === 206;
    let written = append ? existingBytes : 0;
    return await streamToFile(incompletePath, response.body, append, stall, (bytes) => {
      stall.reset();
      written += bytes;
      return onBytes(written);
    });
  } catch (err) {
    if (stall.signal.aborted) {
      return "interrupted";
    }
    throw err;
  } finally {
    stall.stop();
  }
}

export async function getFileSize(filePath: string): Promise<number> {
  try { return (await stat(filePath)).size; }
  catch { return 0; }
}

async function streamToFile(
  filePath: string,
  body: ReadableStream<Uint8Array>,
  append: boolean,
  stall: StallWatchdog,
  onBytes: (bytes: number) => Promise<void>,
): Promise<"written" | "interrupted"> {
  const file = await open(filePath, append ? "a" : "w");
  const reader = body.getReader();
  try {
    for (;;) {
      const read = await stall.bound(reader.read()).catch(() => undefined);
      if (!read) {
        void reader.cancel().catch(() => {});
        return "interrupted";
      }
      if (read.done) {
        return stall.signal.aborted ? "interrupted" : "written";
      }
      const buf = read.value instanceof Uint8Array ? read.value : new Uint8Array(read.value);
      await file.writeFile(buf);
      await onBytes(buf.byteLength);
    }
  } finally {
    await file.close();
  }
}
