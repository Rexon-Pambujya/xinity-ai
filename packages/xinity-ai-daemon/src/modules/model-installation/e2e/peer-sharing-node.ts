/**
 * One daemon's side of the mesh model share, run as its own process by peer-sharing.test.ts so it has a
 * cache of its own. It downloads the models it is told to seed, then serves them until it is killed.
 */
import { meshShareHandler } from "../peer-share";
import { isPublicUngatedRepository } from "../repository-access";
import { downloadModel } from "../vllm-download";

const selfId = process.env.E2E_NODE_ID!;
const members = new Map(Object.entries(JSON.parse(process.env.E2E_MEMBERS ?? "{}") as Record<string, string>));
const seeds = JSON.parse(process.env.E2E_SEED ?? "[]") as { model: string; revision?: string }[];

for (const { model, revision } of seeds) {
  await downloadModel(model, async () => {}, [], { revision });
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: meshShareHandler({ selfId, publicKeyOf: (nodeId) => members.get(nodeId), isShareable: isPublicUngatedRepository }),
});
console.log(JSON.stringify({ port: server.port }));
