import { describe, test, expect, mock, beforeAll, afterAll, beforeEach } from "bun:test";
import type { Server, Subprocess } from "bun";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { generateNodeKeypair, signAsNode } from "common-env";
import { mockConfigModule } from "../../../mock-config";

// Several daemons sharing one model over the mesh: seeds run as their own processes with caches of their own,
// this process installs, and a fake Hugging Face counts every file it hands out.

const root = path.join(os.tmpdir(), `peer-sharing-e2e-${Date.now()}`);
const configModule = mockConfigModule({ VLLM_HF_CACHE_DIR: path.join(root, "installer") });
mock.module("../../../config", () => configModule);
mock.module("../../../logger", () => ({
  rootLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }) },
}));

const { downloadModel, cachedRepoDir } = await import("../vllm-download");
const { meshSourcesFrom, meshTargetsFrom } = await import("../../mesh-network");
const { isPublicUngatedRepository } = await import("../repository-access");
const { config } = configModule;

const bytes = (text: string) => new TextEncoder().encode(text);
const gitSha1 = (data: Uint8Array) => new Bun.CryptoHasher("sha1").update(`blob ${data.byteLength}\0`).update(data).digest("hex");
const sha256 = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

type HubFile = { content: Uint8Array<ArrayBuffer>; lfs: boolean };
type Repo = { gated: false | "manual"; head: string; revisions: Record<string, Record<string, HubFile>> };

const OLD = "1".repeat(40);
const NEW = "2".repeat(40);
const weights = { content: bytes("w".repeat(4096)), lfs: true };
const tokenizer = { content: bytes('{"vocab":["a","b"]}'), lfs: false };
const repos: Record<string, Repo> = {
  "acme/tiny": {
    gated: false,
    head: NEW,
    revisions: {
      [OLD]: { "config.json": { content: bytes('{"layers":1}'), lfs: false }, "model.safetensors": weights, "tokenizer.json": tokenizer },
      [NEW]: { "config.json": { content: bytes('{"layers":2}'), lfs: false }, "model.safetensors": weights, "tokenizer.json": tokenizer },
    },
  },
  "acme/gated": {
    gated: "manual",
    head: NEW,
    revisions: { [NEW]: { "config.json": { content: bytes('{"secret":true}'), lfs: false } } },
  },
};
const digestOf = ({ content, lfs }: HubFile) => (lfs ? sha256(content) : gitSha1(content));

/** File contents the fake hub handed out, as "repo:path". Metadata requests are not counted. */
const hubDownloads: string[] = [];

function fakeHub(): Server<undefined> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const url = new URL(req.url);
      const api = /^\/api\/models\/([^/]+\/[^/]+)(?:\/tree\/([0-9a-f]{40}))?$/.exec(url.pathname);
      if (api) {
        const repo = repos[api[1]!];
        if (!repo) return new Response("Not found", { status: 404 });
        if (!api[2]) return Response.json({ sha: repo.head, private: false, gated: repo.gated });
        return Response.json(Object.entries(repo.revisions[api[2]] ?? {}).map(([filePath, file]) => file.lfs
          ? { type: "file", path: filePath, size: 134, oid: "f".repeat(40), lfs: { size: file.content.byteLength, oid: sha256(file.content) } }
          : { type: "file", path: filePath, size: file.content.byteLength, oid: gitSha1(file.content) }));
      }
      const resolve = /^\/([^/]+\/[^/]+)\/resolve\/([0-9a-f]{40})\/(.+)$/.exec(url.pathname);
      const file = resolve && repos[resolve[1]!]?.revisions[resolve[2]!]?.[resolve[3]!];
      if (!resolve || !file) return new Response("Not found", { status: 404 });
      const headers = file.lfs ? { "x-linked-etag": `"${sha256(file.content)}"`, etag: '"storage-etag"' } : { etag: `"${gitSha1(file.content)}"` };
      if (req.method === "HEAD") return new Response(null, { headers });
      hubDownloads.push(`${resolve[1]}:${resolve[3]}`);
      return new Response(file.content, { headers });
    },
  });
}

const INSTALLER = "00000000-0000-4000-8000-00000000000b";
const installer = generateNodeKeypair();
const signAsInstaller = async (payload: string) => signAsNode(installer.privateKeyPem, payload);

type Seed = { nodeId: string; port: number; cacheDir: string; process: Subprocess };

let hub: Server<undefined>;
const seeds: Seed[] = [];

async function startSeed(name: string, seed: { model: string; revision?: string }[], members: Record<string, string> = { [INSTALLER]: installer.publicKey }): Promise<Seed> {
  const nodeId = `00000000-0000-4000-8000-${String(seeds.length + 1).padStart(12, "0")}`;
  const cacheDir = path.join(root, name);
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "peer-sharing-node.ts")], {
    cwd: path.join(import.meta.dir, "..", "..", "..", ".."),
    env: {
      ...process.env,
      TETHER_URL: "http://localhost:4020",
      TETHER_SECRET: "test",
      XINITY_SECRET_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      INFOSERVER_URL: "http://localhost:19090",
      LOG_LEVEL: "fatal",
      STATE_DIR: path.join(cacheDir, "state"),
      VLLM_HF_CACHE_DIR: cacheDir,
      HF_ENDPOINT: hub.url.origin,
      E2E_NODE_ID: nodeId,
      E2E_MEMBERS: JSON.stringify(members),
      E2E_SEED: JSON.stringify(seed),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = child.stdout.getReader();
  let output = "";
  while (!output.includes("\n")) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`Seed ${name} exited: ${await new Response(child.stderr).text()}`);
    output += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const started = { nodeId, port: (JSON.parse(output.split("\n")[0]!) as { port: number }).port, cacheDir, process: child };
  seeds.push(started);
  return started;
}

const targetsFor = (...peers: Seed[]) => meshTargetsFrom(
  INSTALLER,
  peers.map(({ nodeId, port }) => ({ nodeId, address: "127.0.0.1", probePort: port, publicKey: "" })),
  new Set(peers.map(({ nodeId }) => nodeId)),
  signAsInstaller,
);

let installs = 0;

/** Installs as a fresh node would, with a cache of its own, finding sources the way the daemon does. */
async function install(model: string, peers: Seed[]): Promise<string[]> {
  config.vllm.hfCacheDir = path.join(root, `installer-${++installs}`);
  hubDownloads.length = 0;
  const findSources = await meshSourcesFrom(model, INSTALLER, targetsFor(...peers), isPublicUngatedRepository);
  await downloadModel(model, async () => {}, [], { findSources });
  return hubDownloads.toSorted();
}

function expectInstalled(model: string): void {
  const repo = repos[model]!;
  for (const [filePath, file] of Object.entries(repo.revisions[repo.head]!)) {
    const snapshot = path.join(cachedRepoDir(model), "snapshots", repo.head, filePath);
    expect(new Uint8Array(fs.readFileSync(snapshot))).toEqual(file.content);
    // Cached under the Hub's cache key, which for these files is the digest.
    expect(path.basename(fs.realpathSync(snapshot))).toBe(digestOf(file));
  }
}

beforeAll(() => {
  fs.mkdirSync(root, { recursive: true });
  hub = fakeHub();
  config.hfEndpoint = hub.url.origin;
});

afterAll(async () => {
  seeds.forEach(({ process: child }) => child.kill());
  await Promise.all(seeds.map(({ process: child }) => child.exited));
  await hub.stop(true);
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  hubDownloads.length = 0;
});

describe("sharing a model between nodes over the mesh", () => {
  test("a second node installs a seeded model without downloading any file from Hugging Face", async () => {
    const seed = await startSeed("seed-full", [{ model: "acme/tiny" }]);
    expect(await install("acme/tiny", [seed])).toEqual([]);
    expectInstalled("acme/tiny");
  }, 30_000);

  test("takes the unchanged files from a node that has an older revision, and only the changed one from Hugging Face", async () => {
    const older = await startSeed("seed-older", [{ model: "acme/tiny", revision: OLD }]);
    expect(await install("acme/tiny", [older])).toEqual(["acme/tiny:config.json"]);
    expectInstalled("acme/tiny");
  }, 30_000);

  test("keeps installing from the others when a seed has gone away", async () => {
    const gone = await startSeed("seed-gone", [{ model: "acme/tiny" }]);
    const staying = await startSeed("seed-staying", [{ model: "acme/tiny" }]);
    gone.process.kill();
    await gone.process.exited;

    expect(await install("acme/tiny", [gone, staying])).toEqual([]);
    expectInstalled("acme/tiny");
  }, 30_000);

  test("refuses a seed's corrupted file and fetches that one from Hugging Face", async () => {
    const seed = await startSeed("seed-corrupt", [{ model: "acme/tiny" }]);
    const blob = path.join(seed.cacheDir, "hub", "models--acme--tiny", "blobs", sha256(weights.content));
    fs.writeFileSync(blob, bytes("x".repeat(weights.content.byteLength)));

    expect(await install("acme/tiny", [seed])).toEqual(["acme/tiny:model.safetensors"]);
    expectInstalled("acme/tiny");
  }, 30_000);

  test("gives nothing to a node it does not know as a mesh member", async () => {
    const seed = await startSeed("seed-strangers", [{ model: "acme/tiny" }], { [INSTALLER]: generateNodeKeypair().publicKey });
    expect(await install("acme/tiny", [seed])).toEqual(["acme/tiny:config.json", "acme/tiny:model.safetensors", "acme/tiny:tokenizer.json"]);
    expectInstalled("acme/tiny");
  }, 30_000);

  test("shares nothing of a gated model, on either side", async () => {
    const seed = await startSeed("seed-gated", [{ model: "acme/gated" }]);
    expect(await meshSourcesFrom("acme/gated", INSTALLER, targetsFor(seed), isPublicUngatedRepository)).toBeUndefined();

    // Even a node that asked anyway gets nothing: the seed checks the repository itself.
    const { findPeerSources } = await import("../peer-share");
    config.vllm.hfCacheDir = path.join(root, `installer-${++installs}`);
    hubDownloads.length = 0;
    await downloadModel("acme/gated", async () => {}, [], { findSources: findPeerSources(INSTALLER, targetsFor(seed)) });
    expect(hubDownloads).toEqual(["acme/gated:config.json"]);
    expectInstalled("acme/gated");
  }, 30_000);
});
