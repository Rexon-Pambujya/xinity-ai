import { z } from "zod";
import type { SignedRequest } from "common-env";
import { rootLogger } from "../../logger";

const log = rootLogger.child({ name: "peer-file-query" });

// A repository id has exactly two segments, neither of which can be "." or "..".
const REPO_SEGMENT = String.raw`[A-Za-z0-9][\w.-]*`;
export const REPOSITORY = new RegExp(String.raw`^${REPO_SEGMENT}/${REPO_SEGMENT}$`);
export const CACHE_KEY = /^[0-9a-f]{40,64}$/;
export const DIGEST = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const MAX_QUERY_BYTES = 1024 * 1024;
const MAX_QUERY_FILES = 4096;

export const fileQuerySchema = z.object({
  repository: z.string().regex(REPOSITORY),
  files: z.array(z.object({
    cacheKey: z.string().regex(CACHE_KEY),
    digest: z.string().regex(DIGEST),
    size: z.int().nonnegative(),
  })).max(MAX_QUERY_FILES),
});
export type FileQuery = z.infer<typeof fileQuerySchema>;
export type QueriedFile = FileQuery["files"][number];

/** "unverified" is a file of the right size that nobody has hashed yet. The peer hashes it once it is fetched. */
export const PEER_FILE_STATES = ["verified", "unverified", "downloading", "absent"] as const;
export type PeerFileAvailability = (typeof PEER_FILE_STATES)[number];

export const fileQueryAnswerSchema = z.object({ files: z.array(z.enum(PEER_FILE_STATES)) });
export type FileQueryAnswer = z.infer<typeof fileQueryAnswerSchema>;

/** The body is not signed, so its hash goes into the path, which is. */
export const HAVE_PATH = /^\/have\/([0-9a-f]{64})$/;
export const havePathFor = (body: string) => `/have/${new Bun.CryptoHasher("sha256").update(body).digest("hex")}`;

/** A node that can be asked for files: the leader of this node's group, or a mesh member. */
export type PeerTarget = {
  name: string;
  url: string;
  authorize: (request: SignedRequest) => Promise<string>;
};

export type FileHolder = { peer: PeerTarget; availability: Exclude<PeerFileAvailability, "absent"> };

/** A finished, verified copy beats one nobody has hashed yet, which beats one still on its way. */
export const HOLDER_PREFERENCE: Record<FileHolder["availability"], number> = { verified: 0, unverified: 1, downloading: 2 };

const DEFAULT_PEER_TIMEOUT_MS = 5_000;
const DEFAULT_DEADLINE_MS = 15_000;
const DEFAULT_CONCURRENCY = 3;

async function ask(peer: PeerTarget, query: FileQuery, signal: AbortSignal): Promise<FileQueryAnswer | undefined> {
  const body = JSON.stringify(query);
  const path = havePathFor(body);
  try {
    const res = await fetch(`${peer.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: await peer.authorize({ method: "POST", path }) },
      body,
      signal,
    });
    if (!res.ok) {
      await res.body?.cancel();
      // An older daemon has no such endpoint and answers 404, which is the same as holding nothing.
      log.debug({ peer: peer.name, status: res.status }, "Peer did not answer which model files it has");
      return undefined;
    }
    const answer = fileQueryAnswerSchema.safeParse(await res.json());
    return answer.success && answer.data.files.length === query.files.length ? answer.data : undefined;
  } catch (err) {
    log.debug({ err, peer: peer.name }, "Could not ask a peer which model files it has");
    return undefined;
  }
}

/**
 * Asks the given peers which of a repository's files they hold, and lists the holders of each file by cache
 * key, the best first. A peer that fails, times out or answers nonsense counts as holding nothing, so the
 * worst outcome is downloading from Hugging Face as before.
 */
export async function findFilesOnPeers(
  peers: readonly PeerTarget[],
  repository: string,
  files: readonly QueriedFile[],
  { peerTimeoutMs = DEFAULT_PEER_TIMEOUT_MS, deadlineMs = DEFAULT_DEADLINE_MS, concurrency = DEFAULT_CONCURRENCY } = {},
): Promise<Map<string, FileHolder[]>> {
  const unique = [...new Map(files.map((file) => [file.cacheKey, file])).values()];
  const holders = new Map<string, FileHolder[]>();
  if (unique.length === 0 || peers.length === 0) {
    return holders;
  }
  const query: FileQuery = { repository, files: unique };
  const deadline = AbortSignal.timeout(deadlineMs);
  const queue = [...peers];

  const worker = async () => {
    for (let peer = queue.shift(); peer && !deadline.aborted; peer = queue.shift()) {
      const answer = await ask(peer, query, AbortSignal.any([deadline, AbortSignal.timeout(peerTimeoutMs)]));
      answer?.files.forEach((availability, index) => {
        if (availability === "absent") return;
        const cacheKey = unique[index]!.cacheKey;
        holders.set(cacheKey, [...(holders.get(cacheKey) ?? []), { peer, availability }]);
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, peers.length) }, worker));

  for (const list of holders.values()) {
    list.sort((a, b) => HOLDER_PREFERENCE[a.availability] - HOLDER_PREFERENCE[b.availability]);
  }
  return holders;
}
