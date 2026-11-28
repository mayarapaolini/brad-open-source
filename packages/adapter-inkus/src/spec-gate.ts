import { canonicalJson, sha256Hex } from "@brad/domain";
import type { InkusClient, InkusSpec, InkusSpecFields } from "./types";

/** What the gate reads from Inkus: the spec status and a hash of its content. */
export interface ResolvedInkusSpec {
  status: InkusSpec["status"];
  hash: string;
}

const CONTENT_FIELDS = [
  "mission",
  "scope",
  "responsibilities",
  "prompt",
  "allowed_tools",
  "capabilities",
  "knowledge_domains",
  "model",
  "temperature",
] as const satisfies readonly (keyof InkusSpecFields)[];

/**
 * Canonical hash of a spec's CONTENT. Ids, versions and status are left out on purpose: re-activating an identical
 * spec as a new version must not look like a change. A missing field and `null` hash the same.
 */
export async function inkusSpecHash(spec: InkusSpecFields): Promise<string> {
  const content = Object.fromEntries(CONTENT_FIELDS.map((key) => [key, spec[key] ?? null]));
  return sha256Hex(canonicalJson(content));
}

/**
 * The Inkus side of the pre-execution gate (`createSpecGate` in `@brad/harness`): resolves the spec Inkus considers
 * current for the agent's actor. An agent not linked to an Inkus actor has no spec (`null`). Any error from the client
 * is left to propagate: the gate treats a rejection as "Inkus unavailable", never as permission.
 */
export function createInkusSpecResolver(
  client: Pick<InkusClient, "getActiveSpec">,
  actorIdOf: (agentId: string) => string | undefined,
): (agentId: string) => Promise<ResolvedInkusSpec | null> {
  return async (agentId) => {
    const actorId = actorIdOf(agentId);
    if (!actorId) return null;
    const spec = await client.getActiveSpec(actorId);
    return spec ? { status: spec.status, hash: await inkusSpecHash(spec) } : null;
  };
}
