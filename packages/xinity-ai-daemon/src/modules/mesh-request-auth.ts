import { randomBytes } from "node:crypto";
import { verifyNodeSignature, type SignedRequest } from "common-env";

const SCHEME = "XinityNode";
const MAX_SKEW_MS = 60_000;

export type MeshVerifyFailure = "missing" | "malformed" | "stale" | "unknown-node" | "mismatch" | "replayed";
export type MeshVerifyResult = { ok: true; nodeId: string } | { ok: false; reason: MeshVerifyFailure };

/**
 * The tag keeps a request signature from ever matching a probe answer or a tether report. Naming the target
 * keeps a captured request from being replayed against another member.
 */
function canonicalMeshRequest(fromId: string, toId: string, request: SignedRequest, timestamp: number, nonce: string): string {
  return JSON.stringify(["mesh-request", fromId, toId, request.method.toUpperCase(), request.path, timestamp, nonce]);
}

/** Signs a request to another mesh member with this node's key, so the target knows which member is asking. */
export async function signMeshRequest(
  sign: (payload: string) => Promise<string>,
  fromId: string,
  toId: string,
  request: SignedRequest,
): Promise<string> {
  const timestamp = Date.now();
  const nonce = randomBytes(16).toString("base64url");
  const signature = await sign(canonicalMeshRequest(fromId, toId, request, timestamp, nonce));
  return `${SCHEME} node=${fromId},ts=${timestamp},nonce=${nonce},sig=${signature}`;
}

function parseHeader(header: string): { nodeId: string; timestamp: number; nonce: string; signature: string } | null {
  if (!header.startsWith(`${SCHEME} `)) {
    return null;
  }
  const parts = new Map(
    header.slice(SCHEME.length + 1).split(",").map((pair) => {
      const at = pair.indexOf("=");
      return at === -1 ? ["", ""] : [pair.slice(0, at).trim(), pair.slice(at + 1).trim()];
    }),
  );
  const nodeId = parts.get("node");
  const timestamp = Number(parts.get("ts"));
  const nonce = parts.get("nonce");
  const signature = parts.get("sig");
  if (!nodeId || !Number.isSafeInteger(timestamp) || !nonce || !signature) {
    return null;
  }
  return { nodeId, timestamp, nonce, signature };
}

/**
 * Accepts a request only from a node the tether currently lists as a mesh member, signed with that member's
 * key, addressed to this node, and only once. A member the tether drops loses access with its next answer.
 */
export function createMeshRequestVerifier(selfId: string, publicKeyOf: (nodeId: string) => string | undefined) {
  const expiryByNonce = new Map<string, number>();

  return (header: string | null, request: SignedRequest, now = Date.now()): MeshVerifyResult => {
    if (!header) {
      return { ok: false, reason: "missing" };
    }
    const parsed = parseHeader(header);
    if (!parsed) {
      return { ok: false, reason: "malformed" };
    }
    if (Math.abs(now - parsed.timestamp) > MAX_SKEW_MS) {
      return { ok: false, reason: "stale" };
    }
    const publicKey = publicKeyOf(parsed.nodeId);
    if (!publicKey) {
      return { ok: false, reason: "unknown-node" };
    }
    const payload = canonicalMeshRequest(parsed.nodeId, selfId, request, parsed.timestamp, parsed.nonce);
    if (!verifyNodeSignature(publicKey, payload, parsed.signature)) {
      return { ok: false, reason: "mismatch" };
    }

    // Insertion order roughly follows expiry, so this stops at the first live nonce.
    for (const [key, expiresAt] of expiryByNonce) {
      if (expiresAt >= now) {
        break;
      }
      expiryByNonce.delete(key);
    }
    const key = `${parsed.nodeId}:${parsed.nonce}`;
    if (expiryByNonce.has(key)) {
      return { ok: false, reason: "replayed" };
    }
    expiryByNonce.set(key, parsed.timestamp + MAX_SKEW_MS);
    return { ok: true, nodeId: parsed.nodeId };
  };
}
