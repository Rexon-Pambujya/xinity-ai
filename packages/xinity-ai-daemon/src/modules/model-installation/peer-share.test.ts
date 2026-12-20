import { describe, test, expect, mock, beforeAll, afterAll, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { generateNodeKeypair, signAsNode, signRequest } from "common-env";
import { mockDaemonConfig } from "../../mock-config";

const testCacheDir = path.join(os.tmpdir(), `peer-share-test-${Date.now()}`);

mock.module("../../config", () => ({ config: mockDaemonConfig({ VLLM_HF_CACHE_DIR: testCacheDir }) }));
mock.module("../../logger", () => ({
  rootLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }) },
}));

const { findPeerSources, meshShareHandler, peerFileSource, peerShareHandler, peerSourceFor, rankHolders, uploadLimiter } = await import("./peer-share");
const { signMeshRequest } = await import("../mesh-request-auth");
const { havePathFor } = await import("./peer-file-query");
const { rememberVerifiedBlob } = await import("./cached-blob-check");
const { downloadModel } = await import("./vllm-download");

const SECRET = "group-secret";
const model = "nvidia/Qwen3.8-Flash-Next-NVFP4";
const finished = "a".repeat(64);
const partial = "b".repeat(64);
const blobs = path.join(testCacheDir, "hub", `models--${model.replace("/", "--")}`, "blobs");
const contents = new TextEncoder().encode("0123456789");
const sha256 = new Bun.CryptoHasher("sha256").update(contents).digest("hex");
const gitSha1 = new Bun.CryptoHasher("sha1").update(`blob ${contents.byteLength}\0`).update(contents).digest("hex");
const finishedPath = `/blobs/${model}/${finished}/${sha256}`;

const handle = peerShareHandler(() => SECRET);

function get(blobPath: string, headers: Record<string, string> = {}, signedPath = blobPath): Promise<Response> {
  return handle(new Request(`http://192.168.100.1:29400${blobPath}`, {
    headers: { authorization: signRequest(SECRET, { method: "GET", path: signedPath }), ...headers },
  }));
}

beforeAll(() => {
  fs.mkdirSync(blobs, { recursive: true });
  fs.writeFileSync(path.join(blobs, finished), contents);
  fs.writeFileSync(path.join(blobs, `${partial}.incomplete`), contents.subarray(0, 4));
});

afterAll(() => {
  fs.rmSync(testCacheDir, { recursive: true, force: true });
});

describe("peerShareHandler", () => {
  test("serves a finished file whole and from where a copy left off", async () => {
    const whole = await get(finishedPath);
    expect(whole.status).toBe(200);
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(contents);

    const resumed = await get(finishedPath, { range: "bytes=4-" });
    expect(resumed.status).toBe(206);
    expect(resumed.headers.get("content-range")).toBe("bytes 4-9/10");
    expect(new Uint8Array(await resumed.arrayBuffer())).toEqual(contents.subarray(4));

    expect((await get(finishedPath, { range: "bytes=10-" })).status).toBe(416);
  });

  test("serves a small file checked against its git blob id", async () => {
    fs.writeFileSync(path.join(blobs, gitSha1), contents);
    const small = await get(`/blobs/${model}/${gitSha1}/${gitSha1}`);
    expect(small.status).toBe(200);
    expect(new Uint8Array(await small.arrayBuffer())).toEqual(contents);
  });

  test("serves any repository in its cache, from any revision, not only the model its group runs", async () => {
    const other = "acme/older-model";
    const otherBlobs = path.join(testCacheDir, "hub", "models--acme--older-model", "blobs");
    fs.mkdirSync(otherBlobs, { recursive: true });
    fs.writeFileSync(path.join(otherBlobs, finished), contents);

    expect((await get(`/blobs/${other}/${finished}/${sha256}`)).status).toBe(200);
  });

  test("refuses a file whose content does not match the requested digest", async () => {
    const tampered = "e".repeat(64);
    fs.writeFileSync(path.join(blobs, tampered), "9876543210");

    const refused = await get(`/blobs/${model}/${tampered}/${sha256}`);
    expect(refused.status).toBe(404);
    expect(await refused.json()).toEqual({ state: "absent" });
    expect((await get(`/blobs/${model}/${finished}/${"f".repeat(64)}`)).status).toBe(404);
  });

  test("says how far a file still downloading has got, and when it has no file at all", async () => {
    const downloading = await get(`/blobs/${model}/${partial}/${sha256}`);
    expect(downloading.status).toBe(404);
    expect(await downloading.json()).toEqual({ state: "downloading", bytes: 4 });

    const absent = await get(`/blobs/${model}/${"c".repeat(64)}/${sha256}`);
    expect(await absent.json()).toEqual({ state: "absent" });

    const unknownRepo = await get(`/blobs/nobody/nothing/${finished}/${sha256}`);
    expect(await unknownRepo.json()).toEqual({ state: "absent" });
  });

  test("refuses an unsigned or replayed request, and one signed for another path or digest", async () => {
    const unsigned = await handle(new Request(`http://192.168.100.1:29400${finishedPath}`));
    expect(unsigned.status).toBe(401);

    const authorization = signRequest(SECRET, { method: "GET", path: finishedPath });
    const once = () => handle(new Request(`http://192.168.100.1:29400${finishedPath}`, { headers: { authorization } }));
    expect((await once()).status).toBe(200);
    expect((await once()).status).toBe(401);

    expect((await get(finishedPath, {}, `/blobs/${model}/${partial}/${sha256}`)).status).toBe(401);
    expect((await get(finishedPath, {}, `/blobs/${model}/${finished}/${"f".repeat(64)}`)).status).toBe(401);
  });

  test("answers nothing but blob requests, and never a path outside a repository's blobs", async () => {
    expect((await get("/../../etc/passwd")).status).toBe(404);
    expect((await get(`/blobs/${model}/${finished}`)).status).toBe(404);
    expect((await get(`/blobs/../hub/${finished}/${sha256}`)).status).toBe(404);
    expect((await get(`/blobs/a/../${finished}/${sha256}`)).status).toBe(404);
    expect((await get(`/blobs/a/b/c/${finished}/${sha256}`)).status).toBe(404);
    expect((await get(`/blobs/${model}/${finished}/${sha256.slice(0, 50)}`)).status).toBe(404);
    expect((await handle(new Request(`http://192.168.100.1:29400${finishedPath}`, { method: "DELETE" }))).status).toBe(404);
  });

  test("turns away a scanner's request without a Host header", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handle });
    try {
      const { promise: reply, resolve } = Promise.withResolvers<string>();
      let received = "";
      await Bun.connect({
        hostname: "127.0.0.1",
        port: server.port!,
        socket: {
          open: (socket) => {
            socket.write("GET /nice%20ports%2C/Tri%6Eity.txt%2ebak HTTP/1.0\r\n\r\n");
          },
          data: (_socket, chunk) => {
            received += chunk.toString();
          },
          close: () => resolve(received),
        },
      });

      expect((await reply).split("\r\n")[0]).toBe("HTTP/1.1 400 Bad Request");
    } finally {
      await server.stop(true);
    }
  });
});

describe("asking which files a node has", () => {
  const unchecked = "1".repeat(64);
  const verifiedKey = "2".repeat(64);

  function have(body: string, { signedBody = body, handler = handle }: { signedBody?: string; handler?: typeof handle } = {}) {
    const signedPath = havePathFor(signedBody);
    return handler(new Request(`http://192.168.100.1:29400${havePathFor(body)}`, {
      method: "POST",
      headers: { authorization: signRequest(SECRET, { method: "POST", path: signedPath }) },
      body,
    }));
  }
  const query = (files: { cacheKey: string; digest: string; size: number }[], repository = model) => JSON.stringify({ repository, files });

  test("answers each file from what is on disk and already known, without hashing anything", async () => {
    fs.writeFileSync(path.join(blobs, unchecked), "9876543210");
    fs.writeFileSync(path.join(blobs, verifiedKey), contents);
    await rememberVerifiedBlob(path.join(blobs, verifiedKey), sha256);

    const res = await have(query([
      { cacheKey: verifiedKey, digest: sha256, size: 10 },
      // The wrong content goes unnoticed until the file is fetched, which is when it is hashed.
      { cacheKey: unchecked, digest: sha256, size: 10 },
      { cacheKey: partial, digest: sha256, size: 10 },
      { cacheKey: "c".repeat(64), digest: sha256, size: 10 },
      { cacheKey: verifiedKey, digest: sha256, size: 11 },
    ]));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ files: ["verified", "unverified", "downloading", "absent", "absent"] });
    expect((await get(`/blobs/${model}/${unchecked}/${sha256}`)).status).toBe(404);
  });

  test("answers for any repository in the cache, and absent for one it never had", async () => {
    const res = await have(query([{ cacheKey: finished, digest: sha256, size: 10 }], "nobody/nothing"));
    expect(await res.json()).toEqual({ files: ["absent"] });
  });

  test("refuses a body other than the one that was signed, and an unsigned request", async () => {
    const body = query([{ cacheKey: finished, digest: sha256, size: 10 }]);
    const swapped = await handle(new Request(`http://192.168.100.1:29400${havePathFor(body)}`, {
      method: "POST",
      headers: { authorization: signRequest(SECRET, { method: "POST", path: havePathFor(body) }) },
      body: query([{ cacheKey: verifiedKey, digest: sha256, size: 10 }]),
    }));
    expect(swapped.status).toBe(400);

    expect((await handle(new Request(`http://192.168.100.1:29400${havePathFor(body)}`, { method: "POST", body }))).status).toBe(401);
  });

  test("refuses a query that is malformed, names a path outside the cache, or is too large", async () => {
    expect((await have("not json")).status).toBe(400);
    expect((await have(query([{ cacheKey: "../../etc", digest: sha256, size: 10 }]))).status).toBe(400);
    expect((await have(query([{ cacheKey: finished, digest: sha256, size: 10 }], "../hub"))).status).toBe(400);
    expect((await have(query([{ cacheKey: finished, digest: sha256, size: -1 }]))).status).toBe(400);

    const tooMany = Array.from({ length: 4097 }, () => ({ cacheKey: finished, digest: sha256, size: 10 }));
    expect((await have(query(tooMany))).status).toBe(400);
    expect((await have("x".repeat(1024 * 1024 + 1))).status).toBe(413);
  });
});

describe("meshShareHandler", () => {
  const SERVER = "00000000-0000-4000-8000-000000000002";
  const MEMBER = "00000000-0000-4000-8000-000000000001";
  const member = generateNodeKeypair();
  const shareable = new Set([model]);
  const asked: string[] = [];
  const handleMesh = meshShareHandler({
    selfId: SERVER,
    publicKeyOf: (nodeId) => (nodeId === MEMBER ? member.publicKey : undefined),
    isShareable: async (repository) => {
      asked.push(repository);
      return shareable.has(repository);
    },
  });

  async function meshGet(blobPath: string, from = MEMBER, keys = member): Promise<Response> {
    const authorization = await signMeshRequest(async (payload) => signAsNode(keys.privateKeyPem, payload), from, SERVER, { method: "GET", path: blobPath });
    return handleMesh(new Request(`http://10.0.0.2:29401${blobPath}`, { headers: { authorization } }));
  }

  test("serves a verified file to a mesh member, whole or from where a copy left off", async () => {
    const whole = await meshGet(finishedPath);
    expect(whole.status).toBe(200);
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(contents);

    const authorization = await signMeshRequest(async (payload) => signAsNode(member.privateKeyPem, payload), MEMBER, SERVER, { method: "GET", path: finishedPath });
    const resumed = await handleMesh(new Request(`http://10.0.0.2:29401${finishedPath}`, { headers: { authorization, range: "bytes=4-" } }));
    expect(resumed.status).toBe(206);
    expect(new Uint8Array(await resumed.arrayBuffer())).toEqual(contents.subarray(4));
  });

  test("refuses a node that is not a member, a member's replayed request, and the stack secret alone", async () => {
    const stranger = "00000000-0000-4000-8000-000000000009";
    expect((await meshGet(finishedPath, stranger, generateNodeKeypair())).status).toBe(401);
    expect((await meshGet(finishedPath, MEMBER, generateNodeKeypair())).status).toBe(401);

    const authorization = await signMeshRequest(async (payload) => signAsNode(member.privateKeyPem, payload), MEMBER, SERVER, { method: "GET", path: finishedPath });
    const once = () => handleMesh(new Request(`http://10.0.0.2:29401${finishedPath}`, { headers: { authorization } }));
    expect((await once()).status).toBe(200);
    expect((await once()).status).toBe(401);

    const withSecret = signRequest(SECRET, { method: "GET", path: finishedPath });
    expect((await handleMesh(new Request(`http://10.0.0.2:29401${finishedPath}`, { headers: { authorization: withSecret } }))).status).toBe(401);
  });

  test("refuses files of a repository that is not shareable on the mesh, before looking at the cache", async () => {
    const restricted = "acme/gated-model";
    const restrictedBlobs = path.join(testCacheDir, "hub", "models--acme--gated-model", "blobs");
    fs.mkdirSync(restrictedBlobs, { recursive: true });
    fs.writeFileSync(path.join(restrictedBlobs, finished), contents);

    const refused = await meshGet(`/blobs/${restricted}/${finished}/${sha256}`);
    expect(refused.status).toBe(403);
    expect(asked).toContain(restricted);
  });

  test("asks about a repository only for an authenticated request", async () => {
    const before = asked.length;
    await handleMesh(new Request(`http://10.0.0.2:29401${finishedPath}`));
    expect(asked).toHaveLength(before);
  });

  test("answers which files it has for a shareable repository only", async () => {
    const ask = async (repository: string) => {
      const body = JSON.stringify({ repository, files: [{ cacheKey: finished, digest: sha256, size: 10 }] });
      const signedPath = havePathFor(body);
      const authorization = await signMeshRequest(async (payload) => signAsNode(member.privateKeyPem, payload), MEMBER, SERVER, { method: "POST", path: signedPath });
      return handleMesh(new Request(`http://10.0.0.2:29401${signedPath}`, { method: "POST", headers: { authorization }, body }));
    };

    const shared = await ask(model);
    expect(shared.status).toBe(200);
    expect(await shared.json()).toEqual({ files: [expect.stringMatching(/^(verified|unverified)$/)] });
    expect((await ask("acme/gated-model")).status).toBe(403);
  });

  test("leaves coupled members' requests to the stack secret, without the mesh's repository check", async () => {
    const before = asked.length;
    const restricted = `/blobs/acme/gated-model/${finished}/${sha256}`;
    expect((await get(restricted)).status).toBe(200);
    expect(asked).toHaveLength(before);
  });
});

describe("peerSourceFor", () => {
  const leaderAddress = "192.168.100.1";
  const group = (rank: number, masterHostAddress: string | null) => ({
    id: "group-1", rank, size: 2, parallelism: "tensor" as const, rendezvousPort: 29500, generation: 1,
    addresses: [{ subnet: "192.168.100.0/24", address: "192.168.100.253" }],
    masterAddress: "192.168.100.254",
    masterHost: { machineName: "asus-7", address: masterHostAddress },
    members: [],
  });
  const copyDir = path.join(testCacheDir, "copies");
  const request = (etag: string, stallMs = 1000) => ({
    file: {
      repository: model, revision: "a".repeat(40), path: "model.safetensors", size: contents.byteLength,
      digestAlgorithm: "sha256" as const, digest: sha256,
    },
    etag, incompletePath: path.join(copyDir, `${etag}.incomplete`), stallMs, onBytes: async () => {},
  });
  const peerFile = (state: object) => Response.json(state, { status: 404 });

  async function fetchFromPeer(answer: (attempt: number) => Response, etag: string, stallMs?: number) {
    fs.mkdirSync(copyDir, { recursive: true });
    const calls: { url: string; headers: RequestInit["headers"] }[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      calls.push({ url: String(input), headers: init?.headers });
      return answer(calls.length);
    }) as typeof fetch);
    try {
      const fetched = await peerSourceFor(group(1, leaderAddress))!.fetch(request(etag, stallMs));
      return { fetched, calls, path: request(etag).incompletePath };
    } finally {
      fetchSpy.mockRestore();
    }
  }

  test("names rank 0's machine as the source for the other members, and none for rank 0 or without its address", () => {
    expect(peerSourceFor(group(1, leaderAddress))?.name).toBe("asus-7");
    expect(peerSourceFor(group(0, leaderAddress))).toBeUndefined();
    expect(peerSourceFor(group(1, null))).toBeUndefined();
    expect(peerSourceFor(null)).toBeUndefined();
  });

  test("copies a file rank 0 has finished, with a signed request to its address on the coupling", async () => {
    const { fetched, calls, path: copied } = await fetchFromPeer(() => new Response(contents), "etag-finished");

    expect(fetched).toBe(true);
    expect(calls[0]).toEqual({ url: `http://192.168.100.1:29400/blobs/${model}/etag-finished/${sha256}`, headers: { authorization: expect.stringMatching(/^Xinity /) } });
    expect(new Uint8Array(fs.readFileSync(copied))).toEqual(contents);
  });

  test("waits while rank 0 is still downloading the file, then copies it", async () => {
    const { fetched, calls } = await fetchFromPeer(
      (attempt) => (attempt < 3 ? peerFile({ state: "downloading", bytes: attempt * 4 }) : new Response(contents)),
      "etag-growing",
      200,
    );

    expect(fetched).toBe(true);
    expect(calls).toHaveLength(3);
  });

  test("waits while rank 0 is still verifying the file, including the switch from downloading to verifying", async () => {
    const answers = [
      peerFile({ state: "downloading", bytes: 10 }),
      peerFile({ state: "verifying", bytes: 2 }),
      peerFile({ state: "verifying", bytes: 6 }),
    ];
    const { fetched, calls } = await fetchFromPeer((attempt) => answers[attempt - 1] ?? new Response(contents), "etag-verifying", 200);

    expect(fetched).toBe(true);
    expect(calls).toHaveLength(4);
  });

  test("declines once rank 0's download stops growing, or when it lacks the file or refuses", async () => {
    for (const answer of [() => peerFile({ state: "downloading", bytes: 4 }), () => peerFile({ state: "absent" }), () => new Response("Unauthorized", { status: 401 })]) {
      expect((await fetchFromPeer(answer, "etag-declined", 100)).fetched).toBe(false);
    }
  });

  test("uses the LFS digest for coupled transfers even when the cache key differs", async () => {
    const xetName = "3c653ee4bb017a72ca3b540a8a86828246dc45d6409bb2f89aa115a2f951bab7";
    const file = "model.safetensors";
    const revision = "c".repeat(40);
    const source = peerSourceFor(group(1, leaderAddress));
    for (const valid of [true, false]) {
      const etag = valid ? xetName : "d".repeat(64);
      const peer = mock(() => new Response(valid ? contents : "9876543210"));
      const hub = mock(() => new Response(contents));
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
        const url = String(input);
        if (url.endsWith(`/api/models/${model}`)) return Response.json({ sha: revision });
        if (url.includes("/tree/")) return Response.json([{ type: "file", path: file, lfs: { size: contents.length, oid: sha256 } }]);
        if (init?.method === "HEAD") return new Response(null, { headers: { etag } });
        if (url === `http://${leaderAddress}:29400/blobs/${model}/${etag}/${sha256}`) return peer();
        return hub();
      }) as typeof fetch);
      try {
        await downloadModel(model, async () => {}, [], { source });
        expect(peer).toHaveBeenCalledTimes(1);
        expect(hub).toHaveBeenCalledTimes(valid ? 0 : 1);
        expect(new Uint8Array(fs.readFileSync(path.join(blobs, etag)))).toEqual(contents);
      } finally {
        fetchSpy.mockRestore();
      }
    }
  });
});

describe("choosing peers for a file", () => {
  const target = (name: string) => ({ name, url: `http://${name}`, authorize: async () => "" });
  const holder = (name: string, availability: "verified" | "unverified" | "downloading") => ({ peer: target(name), availability });

  test("puts verified copies first, then unverified ones, then copies still downloading", () => {
    const ranked = rankHolders("node-a", "k".repeat(64), [holder("p1", "downloading"), holder("p2", "unverified"), holder("p3", "verified")]);
    expect(ranked.map(({ availability }) => availability)).toEqual(["verified", "unverified", "downloading"]);
  });

  test("orders equally ready peers the same way on every retry, but differently from node to node", () => {
    const holders = ["p1", "p2", "p3", "p4"].map((name) => holder(name, "verified"));
    const first = (selfId: string) => rankHolders(selfId, "k".repeat(64), holders)[0]!.peer.name;

    expect(rankHolders("node-a", "k".repeat(64), holders)).toEqual(rankHolders("node-a", "k".repeat(64), holders.toReversed()));
    expect(new Set(Array.from({ length: 12 }, (_, index) => first(`node-${index}`))).size).toBeGreaterThan(1);
  });

  test("asks the peers once and offers at most three of them per file", async () => {
    const peers = ["p1", "p2", "p3", "p4"].map(target);
    const asked: unknown[] = [];
    const find = findPeerSources("node-a", peers, async (askedPeers, repository, files) => {
      asked.push({ peers: askedPeers.map(({ name }) => name), repository, files });
      return new Map([["k".repeat(64), peers.map((peer) => ({ peer, availability: "verified" as const }))]]);
    });
    const file = { repository: model, revision: "a".repeat(40), path: "w.safetensors", size: 10, digestAlgorithm: "sha256" as const, digest: sha256 };

    const sources = await find([{ file, cacheKey: "k".repeat(64) }]);
    expect(asked).toEqual([{ peers: ["p1", "p2", "p3", "p4"], repository: model, files: [{ cacheKey: "k".repeat(64), digest: sha256, size: 10 }] }]);
    expect(sources.get("k".repeat(64))).toHaveLength(3);
    expect(await findPeerSources("node-a", [])([{ file, cacheKey: "k".repeat(64) }])).toEqual(new Map());
  });
});

describe("copying a file from a mesh member", () => {
  const SERVER = "00000000-0000-4000-8000-000000000002";
  const CLIENT = "00000000-0000-4000-8000-000000000001";
  const client = generateNodeKeypair();
  const copyDir = path.join(testCacheDir, "mesh-copies");

  test("copies a verified file from a member, signed with the node key, and declines once the member lacks it", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: meshShareHandler({ selfId: SERVER, publicKeyOf: (id) => (id === CLIENT ? client.publicKey : undefined), isShareable: async () => true }),
    });
    try {
      const source = peerFileSource({
        name: SERVER,
        url: `http://127.0.0.1:${server.port}`,
        authorize: (request) => signMeshRequest(async (payload) => signAsNode(client.privateKeyPem, payload), CLIENT, SERVER, request),
      });
      fs.mkdirSync(copyDir, { recursive: true });
      const request = (etag: string) => ({
        file: { repository: model, revision: "a".repeat(40), path: "w.safetensors", size: 10, digestAlgorithm: "sha256" as const, digest: sha256 },
        etag, incompletePath: path.join(copyDir, `${etag}.incomplete`), stallMs: 1000, onBytes: async () => {},
      });

      expect(await source.fetch(request(finished))).toBe(true);
      expect(new Uint8Array(fs.readFileSync(request(finished).incompletePath))).toEqual(contents);
      expect(await source.fetch(request("9".repeat(64)))).toBe(false);
    } finally {
      await server.stop(true);
    }
  });
});

describe("uploadLimiter", () => {
  const big = new Uint8Array(4 * 1024 * 1024).fill(1);
  const serve = () => Promise.resolve(new Response(big));

  test("refuses a third transfer while two run, and frees a slot once a body has been read", async () => {
    const upload = uploadLimiter(2);
    const first = await upload(serve);
    const second = await upload(serve);

    const third = await upload(serve);
    expect(third.status).toBe(503);
    expect(third.headers.get("retry-after")).toBe("5");

    expect((await first.arrayBuffer()).byteLength).toBe(big.byteLength);
    expect((await upload(serve)).status).toBe(200);
    await second.body?.cancel();
  });

  test("frees a slot when the reader goes away, and never holds one for an answer without a file", async () => {
    const upload = uploadLimiter(1);
    const abandoned = await upload(serve);
    await abandoned.body!.cancel();
    expect((await upload(() => Promise.resolve(Response.json({ state: "absent" }, { status: 404 })))).status).toBe(404);
    const next = await upload(serve);
    expect(next.status).toBe(200);
    await next.body?.cancel();
  });

  test("frees a slot when a real client disconnects mid-transfer", async () => {
    const upload = uploadLimiter(1);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => upload(() => Promise.resolve(new Response(new Uint8Array(64 * 1024 * 1024)))) });
    try {
      const controller = new AbortController();
      const res = await fetch(`http://127.0.0.1:${server.port}/`, { signal: controller.signal });
      const reader = res.body!.getReader();
      await reader.read();
      expect((await fetch(`http://127.0.0.1:${server.port}/`)).status).toBe(503);

      controller.abort();
      await reader.cancel().catch(() => {});
      let status = 503;
      for (let attempt = 0; attempt < 50 && status === 503; attempt++) {
        await Bun.sleep(20);
        const retry = await fetch(`http://127.0.0.1:${server.port}/`);
        status = retry.status;
        await retry.body?.cancel();
      }
      expect(status).toBe(200);
    } finally {
      await server.stop(true);
    }
  });

  test("leaves the coupling unlimited and the mesh's file queries outside the limit", async () => {
    const SERVER = "00000000-0000-4000-8000-000000000002";
    const MEMBER = "00000000-0000-4000-8000-000000000001";
    const member = generateNodeKeypair();
    const handleMesh = meshShareHandler({ selfId: SERVER, publicKeyOf: () => member.publicKey, isShareable: async () => true, maxUploads: 1 });
    const sign = (method: string, signedPath: string) => signMeshRequest(async (payload) => signAsNode(member.privateKeyPem, payload), MEMBER, SERVER, { method, path: signedPath });

    const holding = await handleMesh(new Request(`http://10.0.0.2:29401${finishedPath}`, { headers: { authorization: await sign("GET", finishedPath) } }));
    expect(holding.status).toBe(200);
    expect((await handleMesh(new Request(`http://10.0.0.2:29401${finishedPath}`, { headers: { authorization: await sign("GET", finishedPath) } }))).status).toBe(503);

    const body = JSON.stringify({ repository: model, files: [{ cacheKey: finished, digest: sha256, size: 10 }] });
    const query = await handleMesh(new Request(`http://10.0.0.2:29401${havePathFor(body)}`, { method: "POST", headers: { authorization: await sign("POST", havePathFor(body)) }, body }));
    expect(query.status).toBe(200);

    const coupled = await Promise.all([get(finishedPath), get(finishedPath), get(finishedPath)]);
    expect(coupled.map(({ status }) => status)).toEqual([200, 200, 200]);
    await holding.body?.cancel();
  });
});
