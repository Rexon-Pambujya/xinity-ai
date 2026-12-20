import { rootLogger } from "../../logger";
import { hfUrl } from "./vllm-download";

const log = rootLogger.child({ name: "repository-access" });

const ANSWER_TTL_MS = 10 * 60_000;
const LOOKUP_TIMEOUT_MS = 10_000;

type Answer = { open: boolean; until: number };

const answers = new Map<string, Answer>();
const lookups = new Map<string, Promise<boolean>>();

async function lookUp(model: string, now: number): Promise<boolean> {
  try {
    // Deliberately without the node's token: the question is what anyone may download.
    const res = await fetch(hfUrl(`/api/models/${model}`), { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
    if (!res.ok) {
      await res.body?.cancel();
      // The Hub hides private and gated repositories from anonymous callers behind 401, 403 and 404.
      if ([401, 403, 404].includes(res.status)) answers.set(model, { open: false, until: now + ANSWER_TTL_MS });
      return false;
    }
    const info = (await res.json()) as { private?: unknown; gated?: unknown };
    // A mirror that leaves out either field gives no answer to rely on, so its repositories are not shared.
    const open = info.private === false && info.gated === false;
    answers.set(model, { open, until: now + ANSWER_TTL_MS });
    return open;
  } catch (err) {
    log.warn({ err, model }, "Cannot tell whether a repository is public, not sharing its files on the mesh");
    return false;
  }
}

/**
 * Mesh peers only get files anyone could download from the Hub. Access to private and gated repositories is
 * granted per account, so sharing them could hand a file to a node whose operator was never granted it.
 */
export function isPublicUngatedRepository(model: string, now = Date.now()): Promise<boolean> {
  const answer = answers.get(model);
  if (answer && answer.until > now) {
    return Promise.resolve(answer.open);
  }
  let lookup = lookups.get(model);
  if (!lookup) {
    lookup = lookUp(model, now).finally(() => lookups.delete(model));
    lookups.set(model, lookup);
  }
  return lookup;
}
