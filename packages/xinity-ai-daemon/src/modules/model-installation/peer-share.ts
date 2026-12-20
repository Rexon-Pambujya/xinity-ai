import type { BunFile, Server } from "bun";
import { stat } from "node:fs/promises";
import path from "node:path";
import { createRequestVerifier, rdmaPathsOf, signRequest, type DesiredGroup } from "common-env";
import { config } from "../../config";
import { rootLogger } from "../../logger";
import { createMeshRequestVerifier } from "../mesh-request-auth";
import { lastInterconnectCheck } from "../statekeeper";
import type { SyncInstallation } from "../db-sync";
import { cachedBlobState, knownBlobState } from "./cached-blob-check";
import { resolveInstallationEntry } from "./catalog";
import {
  CACHE_KEY,
  DIGEST,
  HAVE_PATH,
  MAX_QUERY_BYTES,
  REPOSITORY,
  fileQuerySchema,
  havePathFor,
  type FileQuery,
  type FileQueryAnswer,
  type PeerFileAvailability,
  type PeerTarget,
} from "./peer-file-query";
import { cachedRepoDir, streamResumed, type FileRequest, type FileSource } from "./vllm-download";

const log = rootLogger.child({ name: "peer-share" });

const PEER_SHARE_PORT = 29400;

// The cache key names the blob, and the digest is what its content must hash to, since Xet-stored files are
// cached under another name.
const BLOB_PATH = /^\/blobs\/([^/]+\/[^/]+)\/([^/]+)\/([^/]+)$/;

/** Whether a request on the mesh port is for the model share rather than a probe. */
export const isShareRequestPath = (pathname: string) => pathname.startsWith("/blobs/") || pathname.startsWith("/have/");

type PeerFileState = { state: "downloading" | "verifying"; bytes: number } | { state: "absent" };

async function fileSize(file: string): Promise<number | undefined> {
  return (await stat(file).catch(() => undefined))?.size;
}

function rangeResponse(file: BunFile, size: number, range: string | null): Response {
  const match = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
  if (!match) {
    return new Response(file, { headers: { "accept-ranges": "bytes", "content-length": String(size) } });
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start > end) {
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
  }
  return new Response(file.slice(start, end + 1), {
    status: 206,
    headers: { "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(end - start + 1) },
  });
}

type BlobRequest = { model: string; cacheKey: string; digest: string };
type ShareRequest = { path: string } & ({ kind: "blob"; blob: BlobRequest } | { kind: "have"; bodyDigest: string });

function shareRequestOf(req: Request): ShareRequest | Response {
  const url = URL.parse(req.url);
  if (!url) {
    return new Response("Bad Request", { status: 400 });
  }
  const blob = req.method === "GET" ? BLOB_PATH.exec(url.pathname) : null;
  if (blob && REPOSITORY.test(blob[1]!) && CACHE_KEY.test(blob[2]!) && DIGEST.test(blob[3]!)) {
    return { path: url.pathname, kind: "blob", blob: { model: blob[1]!, cacheKey: blob[2]!, digest: blob[3]! } };
  }
  const have = req.method === "POST" ? HAVE_PATH.exec(url.pathname) : null;
  if (have) {
    return { path: url.pathname, kind: "have", bodyDigest: have[1]! };
  }
  return new Response("Not found", { status: 404 });
}

const blobPathOf = (model: string, cacheKey: string) => path.join(cachedRepoDir(model), "blobs", cacheKey);

// Any file in the cache is shared, from any revision, but only once its content matches the digest.
async function serveCachedBlob({ model, cacheKey, digest }: BlobRequest, range: string | null): Promise<Response> {
  const blob = blobPathOf(model, cacheKey);
  const cached = await cachedBlobState(blob, digest);
  if (cached.state === "verified") {
    return rangeResponse(Bun.file(blob), cached.size, range);
  }
  if (cached.state === "verifying") {
    return Response.json(cached satisfies PeerFileState, { status: 404 });
  }
  const bytes = await fileSize(`${blob}.incomplete`);
  const state: PeerFileState = bytes === undefined ? { state: "absent" } : { state: "downloading", bytes };
  return Response.json(state, { status: 404 });
}

async function readFileQuery(req: Request, bodyDigest: string): Promise<FileQuery | Response> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_QUERY_BYTES) {
    return new Response("Payload Too Large", { status: 413 });
  }
  const body = await req.text();
  if (Buffer.byteLength(body) > MAX_QUERY_BYTES) {
    return new Response("Payload Too Large", { status: 413 });
  }
  // The signature covers the path, and the path names the body's hash.
  if (havePathFor(body) !== `/have/${bodyDigest}`) {
    return new Response("Body does not match the signed request", { status: 400 });
  }
  const parsed = fileQuerySchema.safeParse(JSON.parse(body || "null"));
  return parsed.success ? parsed.data : new Response("Bad Request", { status: 400 });
}

// Answered from what is on disk and already known, never by hashing, so asking stays cheap for the peer.
async function answerFileQuery({ repository, files }: FileQuery): Promise<FileQueryAnswer> {
  const states = await Promise.all(files.map(async ({ cacheKey, digest, size }): Promise<PeerFileAvailability> => {
    const blob = blobPathOf(repository, cacheKey);
    const known = await knownBlobState(blob, digest, size);
    if (known !== "absent") {
      return known === "verified" ? "verified" : "unverified";
    }
    return (await fileSize(`${blob}.incomplete`)) === undefined ? "absent" : "downloading";
  }));
  return { files: states };
}

type Authenticate = (req: Request, path: string) => { ok: true } | { ok: false; reason: string };

function createShareHandler(authenticate: Authenticate, isShareable: (model: string) => Promise<boolean>) {
  return async (req: Request): Promise<Response> => {
    const parsed = shareRequestOf(req);
    if (parsed instanceof Response) {
      return parsed;
    }
    const verdict = authenticate(req, parsed.path);
    if (!verdict.ok) {
      return new Response(`Unauthorized: ${verdict.reason}`, { status: 401 });
    }
    if (parsed.kind === "blob") {
      if (!(await isShareable(parsed.blob.model))) {
        return new Response("Not shared", { status: 403 });
      }
      return serveCachedBlob(parsed.blob, req.headers.get("range"));
    }
    const query = await readFileQuery(req, parsed.bodyDigest).catch(() => new Response("Bad Request", { status: 400 }));
    if (query instanceof Response) {
      return query;
    }
    if (!(await isShareable(query.repository))) {
      return new Response("Not shared", { status: 403 });
    }
    return Response.json(await answerFileQuery(query));
  };
}

/** Serves the members of this node's groups, which prove they hold the stack's secret, every cached file. */
export function peerShareHandler(secret: () => string): (req: Request) => Promise<Response> {
  const verify = createRequestVerifier();
  return createShareHandler(
    (req, signedPath) => verify(secret(), req.headers.get("authorization"), { method: req.method, path: signedPath }),
    async () => true,
  );
}

export type MeshShareOptions = {
  selfId: string;
  /** The key the tether currently lists for a mesh member, or nothing for a node that is not one. */
  publicKeyOf: (nodeId: string) => string | undefined;
  isShareable: (model: string) => Promise<boolean>;
};

/** Serves the other mesh members, which sign with their own node keys, files of shareable repositories only. */
export function meshShareHandler({ selfId, publicKeyOf, isShareable }: MeshShareOptions): (req: Request) => Promise<Response> {
  const verify = createMeshRequestVerifier(selfId, publicKeyOf);
  return createShareHandler(
    (req, signedPath) => verify(req.headers.get("authorization"), { method: req.method, path: signedPath }),
    isShareable,
  );
}

function createPeerShare(handler: (req: Request) => Promise<Response>) {
  let servers: Server<undefined>[] = [];
  let boundTo = "";
  const stop = () => {
    servers.forEach((server) => void server.stop(true));
    servers = [];
    boundTo = "";
  };
  return {
    share(addresses: string[]) {
      const key = addresses.toSorted().join(",");
      if (key === boundTo) {
        return;
      }
      stop();
      boundTo = key;
      servers = addresses.flatMap((address) => {
        try {
          return [Bun.serve({ hostname: address, port: PEER_SHARE_PORT, maxRequestBodySize: MAX_QUERY_BYTES, fetch: handler })];
        } catch (err) {
          log.warn({ err, address }, "Cannot share model files on this coupling address");
          return [];
        }
      });
      if (servers.length > 0) {
        log.info({ addresses, port: PEER_SHARE_PORT }, "Sharing model files with the other members of its groups");
      }
    },
  };
}

const peerShare = createPeerShare(peerShareHandler(() => config.tether.secret));

export async function sharePeerFilesFor(installations: SyncInstallation[]): Promise<void> {
  // Rank 0 downloads a group's model first, so it shares it with the other members, on its own coupled addresses.
  const leading = installations.filter((installation) => installation.group?.rank === 0);
  const entries = await Promise.all(leading.map((installation) => resolveInstallationEntry(installation.specifier, "vllm")));
  const leadsVllmModel = entries.some(Boolean);
  const subnets = new Set(leading.flatMap((installation) => installation.group!.addresses.map(({ subnet }) => subnet)));
  const addresses = lastInterconnectCheck().flatMap(rdmaPathsOf).filter(({ subnet }) => subnets.has(subnet)).map(({ address }) => address);
  peerShare.share(leadsVllmModel ? [...new Set(addresses)] : []);
}

const PEER_POLL_MS = 5_000;

async function copyFromPeer(
  url: string,
  machine: string,
  { file, etag, incompletePath, stallMs, onBytes }: FileRequest,
): Promise<boolean> {
  const model = file.repository;
  const blobPath = `/blobs/${model}/${etag}/${file.digest}`;
  let peerProgress = "";
  let grewAt = Date.now();
  // The peer serves only files it has finished and verified, so one it is still downloading or hashing is
  // waited for while that makes progress.
  const request = (fromByte: number, signal: AbortSignal) => fetch(`${url}${blobPath}`, {
    headers: {
      authorization: signRequest(config.tether.secret, { method: "GET", path: blobPath }),
      ...(fromByte > 0 ? { Range: `bytes=${fromByte}-` } : {}),
    },
    signal,
  });
  while (Date.now() - grewAt < stallMs) {
    let outcome: Awaited<ReturnType<typeof streamResumed>>;
    try {
      outcome = await streamResumed(incompletePath, stallMs, onBytes, request);
    } catch (err) {
      log.warn({ err, model, etag, peer: machine }, "Copy from the peer failed, downloading the file instead");
      return false;
    }
    if (outcome === "interrupted") {
      log.warn({ model, etag, peer: machine }, "Copy from the peer was interrupted, downloading the file instead");
      return false;
    }
    if (outcome === "written") {
      return true;
    }
    const peerFile = outcome.status === 404 ? (await outcome.json().catch(() => undefined)) as PeerFileState | undefined : undefined;
    if (peerFile?.state !== "downloading" && peerFile?.state !== "verifying") {
      return false;
    }
    const progress = `${peerFile.state}:${peerFile.bytes}`;
    if (progress !== peerProgress) {
      peerProgress = progress;
      grewAt = Date.now();
    }
    await Bun.sleep(Math.min(PEER_POLL_MS, stallMs / 4));
  }
  return false;
}

/** The leader of this node's group, asked over the coupling with the stack's secret like its file transfers. */
export function groupLeaderTarget(group: DesiredGroup | null | undefined): PeerTarget | undefined {
  if (!group || group.rank === 0 || !group.masterHost.address) {
    return undefined;
  }
  return {
    name: group.masterHost.machineName,
    url: `http://${group.masterHost.address}:${PEER_SHARE_PORT}`,
    authorize: async (request) => signRequest(config.tether.secret, request),
  };
}

export function peerSourceFor(group: DesiredGroup | null | undefined): FileSource | undefined {
  if (!group || group.rank === 0) {
    return undefined;
  }
  const { machineName, address } = group.masterHost;
  return address ? {
    name: machineName,
    fetch: (request) => copyFromPeer(`http://${address}:${PEER_SHARE_PORT}`, machineName, request),
  } : undefined;
}
