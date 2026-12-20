import type { Server } from "bun";
import { networkInterfaces } from "node:os";
import { inSubnet, type MeshEndpoint, type MeshHealth, type MeshPeer } from "common-env";

import { config } from "../config";
import { rootLogger } from "../logger";
import { probeAnswerer, probePeer } from "./mesh-probe";
import { signMeshRequest } from "./mesh-request-auth";
import { MAX_QUERY_BYTES, type PeerTarget } from "./model-installation/peer-file-query";
import { findPeerSources, isShareRequestPath, meshShareHandler } from "./model-installation/peer-share";
import { provideMeshSources } from "./model-installation/peer-sources";
import type { FindSources } from "./model-installation/vllm-download";
import { isPublicUngatedRepository } from "./model-installation/repository-access";
import { signPayloadAsNode } from "./statekeeper";
import { reportMesh } from "./tether-client";

const log = rootLogger.child({ name: "mesh" });

const MESH_ROUND_MS = 25_000;
const MISSES_BEFORE_LOST = 3;

let peers: MeshPeer[] = [];
let reachable = new Set<string>();
let misses = new Map<string, number>();
let listener: { endpoint: MeshEndpoint; server: Server<undefined> } | null = null;

function meshAddressOn(network: string): string | null {
  const candidates = Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
    (addresses ?? [])
      .filter((address) => address.family === "IPv4" && !address.internal)
      .map((address) => ({ name, address: address.address })),
  );
  const isOnNetwork = network.includes("/")
    ? (candidate: { address: string }) => inSubnet(candidate.address, network)
    : (candidate: { name: string }) => candidate.name === network;
  return candidates.find(isOnNetwork)?.address ?? null;
}

// Read on every call, since the network's interface can come up after the daemon starts.
function meshEndpoint(): MeshEndpoint | null {
  if (!config.mesh) {
    return null;
  }
  const address = meshAddressOn(config.mesh.network);
  return address ? { address, probePort: config.mesh.probePort } : null;
}

export function meshHealth(): MeshHealth | undefined {
  if (!config.mesh) {
    return undefined;
  }
  return { network: config.mesh.network, address: meshEndpoint()?.address ?? null };
}

function setPeers(next: MeshPeer[]): void {
  if (!Bun.deepEquals(next, peers)) {
    log.info({ peers: next.map(({ nodeId, address }) => ({ nodeId, address })) }, "Mesh peers changed");
  }
  peers = next;
}

// One port for everything the members ask each other, so operators open a single port on the mesh network.
export function meshRequestHandler(nodeId: string, sign: (payload: string) => Promise<string>): (req: Request) => Promise<Response> {
  const answerProbe = probeAnswerer(nodeId, sign);
  const shareFiles = meshShareHandler({
    selfId: nodeId,
    publicKeyOf: (peerId) => peers.find((peer) => peer.nodeId === peerId)?.publicKey,
    isShareable: isPublicUngatedRepository,
  });
  return async (req) => {
    const pathname = URL.parse(req.url)?.pathname;
    if (!pathname || !isShareRequestPath(pathname)) {
      return answerProbe(req);
    }
    return config.mesh?.modelSharing ? shareFiles(req) : new Response("Not found", { status: 404 });
  };
}

function listenFor(nodeId: string, endpoint: MeshEndpoint | null): void {
  if (Bun.deepEquals(endpoint, listener?.endpoint ?? null)) {
    return;
  }
  void listener?.server.stop(true);
  listener = null;
  if (!endpoint) {
    return;
  }
  try {
    const server = Bun.serve({ hostname: endpoint.address, port: endpoint.probePort, maxRequestBodySize: MAX_QUERY_BYTES, fetch: meshRequestHandler(nodeId, signPayloadAsNode) });
    listener = { endpoint, server };
    log.info({ ...endpoint, modelSharing: config.mesh?.modelSharing ?? false }, "Answering mesh probes");
  } catch (err) {
    log.error({ err, ...endpoint }, "Cannot answer mesh probes");
  }
}

async function probePeers(nodeId: string): Promise<string[]> {
  const results = await Promise.all(peers.map(async (peer) => ({ peer, reached: await probePeer(nodeId, peer) })));
  const previous = misses;
  misses = new Map(results.map(({ peer, reached }) => [peer.nodeId, reached ? 0 : (previous.get(peer.nodeId) ?? MISSES_BEFORE_LOST) + 1]));
  for (const { peer } of results) {
    if (misses.get(peer.nodeId) === MISSES_BEFORE_LOST) {
      log.warn({ nodeId: peer.nodeId, address: peer.address }, "Lost mesh peer");
    }
  }
  return [...misses].filter(([, missed]) => missed < MISSES_BEFORE_LOST).map(([peerId]) => peerId);
}

/** The members a node can ask for model files: those it reached on its last rounds, other than itself. */
export function meshTargetsFrom(
  nodeId: string,
  members: readonly MeshPeer[],
  reached: ReadonlySet<string>,
  sign: (payload: string) => Promise<string>,
): PeerTarget[] {
  return members
    .filter((peer) => peer.nodeId !== nodeId && reached.has(peer.nodeId))
    .map((peer) => ({
      name: peer.nodeId,
      url: `http://${peer.address}:${peer.probePort}`,
      authorize: (request) => signMeshRequest(sign, nodeId, peer.nodeId, request),
    }));
}

/** Asking is part of model sharing, so a node that does not share asks nobody either. */
export function meshFileTargets(nodeId: string): PeerTarget[] {
  return config.mesh?.modelSharing ? meshTargetsFrom(nodeId, peers, reachable, signPayloadAsNode) : [];
}

/**
 * Mesh members are asked about public, ungated models only, the same rule they serve by, so the name of a
 * private or gated model never goes out to them.
 */
export async function meshSourcesFrom(
  model: string,
  selfId: string,
  targets: readonly PeerTarget[],
  isShareable: (model: string) => Promise<boolean>,
): Promise<FindSources | undefined> {
  if (targets.length === 0 || !(await isShareable(model))) {
    return undefined;
  }
  return findPeerSources(selfId, targets);
}

export function startMesh(nodeId: string): () => void {
  let timer: Timer | undefined;
  let stopped = false;
  const round = async () => {
    const endpoint = meshEndpoint();
    listenFor(nodeId, endpoint);
    const reached = endpoint ? await probePeers(nodeId) : [];
    reachable = new Set(reached);
    const answer = await reportMesh({ nodeId, endpoint, reachable: reached });
    if (answer) {
      setPeers(answer.peers);
    }
    // A node outside the mesh reports once, so a membership from an earlier config does not outlive it.
    if (!stopped && (config.mesh || !answer)) {
      timer = setTimeout(() => void round(), MESH_ROUND_MS);
    }
  };
  void round();
  provideMeshSources((model) => meshSourcesFrom(model, nodeId, meshFileTargets(nodeId), isPublicUngatedRepository));
  return () => {
    stopped = true;
    clearTimeout(timer);
    listenFor(nodeId, null);
    provideMeshSources(undefined);
  };
}
