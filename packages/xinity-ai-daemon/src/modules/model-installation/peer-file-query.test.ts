import { describe, test, expect, mock, afterAll } from "bun:test";
import type { Server } from "bun";

mock.module("../../logger", () => ({
  rootLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }) },
}));

const { findFilesOnPeers, havePathFor } = await import("./peer-file-query");
type PeerTarget = import("./peer-file-query").PeerTarget;

const repository = "acme/model";
const fileA = { cacheKey: "a".repeat(64), digest: "a".repeat(64), size: 10 };
const fileB = { cacheKey: "b".repeat(40), digest: "b".repeat(40), size: 3 };

const servers: Server<undefined>[] = [];
afterAll(() => servers.forEach((server) => void server.stop(true)));

type Seen = { path: string; authorization: string | null; body: string };

function peer(name: string, answer: (seen: Seen) => Response | Promise<Response>): PeerTarget & { seen: Seen[] } {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const entry = { path: new URL(req.url).pathname, authorization: req.headers.get("authorization"), body: await req.text() };
      seen.push(entry);
      return answer(entry);
    },
  });
  servers.push(server);
  return { name, url: `http://127.0.0.1:${server.port}`, authorize: async ({ method, path }) => `signed ${method} ${path}`, seen };
}

const states = (...files: string[]) => () => Response.json({ files });

describe("findFilesOnPeers", () => {
  test("lists each file's holders, verified copies first, and leaves out peers that lack it", async () => {
    const downloading = peer("downloading", states("downloading", "absent"));
    const verified = peer("verified", states("verified", "unverified"));
    const empty = peer("empty", states("absent", "absent"));

    const holders = await findFilesOnPeers([downloading, verified, empty], repository, [fileA, fileB]);

    expect(holders.get(fileA.cacheKey)?.map(({ peer: { name }, availability }) => [name, availability])).toEqual([
      ["verified", "verified"],
      ["downloading", "downloading"],
    ]);
    expect(holders.get(fileB.cacheKey)?.map(({ peer: { name }, availability }) => [name, availability])).toEqual([["verified", "unverified"]]);
  });

  test("signs one request per peer whose path names the hash of the body it sends", async () => {
    const target = peer("one", states("verified", "verified"));
    await findFilesOnPeers([target], repository, [fileA, fileB]);

    expect(target.seen).toHaveLength(1);
    const [{ path, authorization, body }] = target.seen as [Seen];
    expect(path).toBe(havePathFor(body));
    expect(authorization).toBe(`signed POST ${path}`);
    expect(JSON.parse(body)).toEqual({ repository, files: [fileA, fileB] });
  });

  test("asks about a file listed twice only once", async () => {
    const target = peer("one", states("verified"));
    const holders = await findFilesOnPeers([target], repository, [fileA, fileA]);

    expect(JSON.parse(target.seen[0]!.body).files).toEqual([fileA]);
    expect(holders.get(fileA.cacheKey)).toHaveLength(1);
  });

  test("treats a peer that fails, is older, answers nonsense or cannot be reached as holding nothing", async () => {
    const working = peer("working", states("verified"));
    const peers = [
      peer("failing", () => new Response("boom", { status: 500 })),
      peer("older", () => new Response("Not found", { status: 404 })),
      peer("nonsense", () => Response.json({ files: ["maybe"] })),
      peer("short", states()),
      { name: "gone", url: "http://127.0.0.1:1", authorize: async () => "x" },
      working,
    ];

    const holders = await findFilesOnPeers(peers, repository, [fileA]);
    expect(holders.get(fileA.cacheKey)?.map(({ peer: { name } }) => name)).toEqual(["working"]);
  });

  test("gives up on a slow peer, and stops asking new peers once the deadline passes", async () => {
    const slow = peer("slow", async () => {
      await Bun.sleep(1_000);
      return states("verified")();
    });
    const fast = peer("fast", states("verified"));
    const holders = await findFilesOnPeers([slow, fast], repository, [fileA], { peerTimeoutMs: 100 });
    expect(holders.get(fileA.cacheKey)?.map(({ peer: { name } }) => name)).toEqual(["fast"]);

    const late = peer("late", states("verified"));
    const started = Date.now();
    const afterDeadline = await findFilesOnPeers([slow, late], repository, [fileA], { concurrency: 1, deadlineMs: 150 });
    expect(afterDeadline.size).toBe(0);
    expect(late.seen).toHaveLength(0);
    expect(Date.now() - started).toBeLessThan(900);
  });

  test("asks at most three peers at a time", async () => {
    let open = 0;
    let most = 0;
    const peers = Array.from({ length: 7 }, (_, index) => peer(`peer-${index}`, async () => {
      most = Math.max(most, ++open);
      await Bun.sleep(30);
      open--;
      return states("verified")();
    }));

    const holders = await findFilesOnPeers(peers, repository, [fileA]);
    expect(most).toBe(3);
    expect(holders.get(fileA.cacheKey)).toHaveLength(7);
  });

  test("asks nobody when there is nothing to ask about or no one to ask", async () => {
    const target = peer("idle", states());
    expect((await findFilesOnPeers([target], repository, [])).size).toBe(0);
    expect((await findFilesOnPeers([], repository, [fileA])).size).toBe(0);
    expect(target.seen).toHaveLength(0);
  });
});
