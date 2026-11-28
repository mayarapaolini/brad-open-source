import { canonicalJson, isGrantValid, sha256Hex, type ConsentGrant } from "@brad/domain";
import { capabilitiesFromSpec } from "./mapping";
import type { InkusReadClient, InkusSpec, InkusSpecFields } from "./types";

export type SkillState = "active" | "draft" | "deprecated" | "missing";
export type GrantState = "granted" | "requested_not_granted" | "granted_not_requested" | "expired_or_revoked";

export interface ResolvedSkill {
  skillId: string;
  version: number;
  state: SkillState;
}

/** The grants the spec asks for, crossed with the grants that exist. `unknown` when the read failed: never "ok". */
export type GrantsReport = { known: true; entries: { capability: string; state: GrantState }[] } | { known: false };

/** What the gate reads from Inkus: the spec status, a hash of its content, its skills and the grant picture. */
export interface ResolvedInkusSpec {
  status: InkusSpec["status"];
  hash: string;
  skills: ResolvedSkill[];
  grants: GrantsReport;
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
  "skill_refs",
] as const satisfies readonly (keyof InkusSpecFields)[];

/**
 * Canonical hash of a spec's CONTENT (including the pinned skill references). Ids, versions and status are left out on
 * purpose: re-activating an identical spec as a new version must not look like a change. A missing field and `null` hash
 * the same.
 */
export async function inkusSpecHash(spec: InkusSpecFields): Promise<string> {
  const content = Object.fromEntries(CONTENT_FIELDS.map((key) => [key, spec[key] ?? null]));
  return sha256Hex(canonicalJson(content));
}

/**
 * Crosses what the spec requests with the grants that exist (plan 9.4). A grant counts as granted only while valid
 * (`isGrantValid`: not revoked, not expired). Per capability a valid grant wins over an expired or revoked one.
 */
export function classifyGrants(requested: readonly string[], grants: readonly ConsentGrant[], now: string): GrantsReport {
  const wanted = new Set(requested);
  const byCapability = new Map<string, ConsentGrant[]>();
  for (const grant of grants) byCapability.set(grant.capability, [...(byCapability.get(grant.capability) ?? []), grant]);
  const entries: { capability: string; state: GrantState }[] = [];
  for (const capability of new Set([...requested, ...byCapability.keys()])) {
    const have = byCapability.get(capability) ?? [];
    const valid = have.some((g) => isGrantValid(g, now));
    let state: GrantState;
    if (valid) state = wanted.has(capability) ? "granted" : "granted_not_requested";
    else if (have.length > 0) state = "expired_or_revoked";
    else state = "requested_not_granted";
    entries.push({ capability, state });
  }
  return { known: true, entries };
}

/**
 * The Inkus side of the pre-execution gate (`createSpecGate` in `@brad/harness`). It takes the READ client only
 * (`InkusReadClient` has no write method), so nothing on the execution path can write to Inkus.
 *  - An agent not linked to an Inkus actor has no spec (`null`).
 *  - Each skill the spec pins is looked up by id and version: absent → "missing", else its status.
 *  - A failed read of the spec or of a skill propagates: the gate treats a rejection as "Inkus unavailable", never as
 *    permission. A failed read of the grants does not: it becomes `{ known: false }` ("unknown"), because grants are
 *    informational and the policy engine, not the gate, decides permissions at run time.
 */
export function createInkusSpecResolver(
  client: InkusReadClient,
  actorIdOf: (agentId: string) => string | undefined,
  options: { now?: () => string } = {},
): (agentId: string) => Promise<ResolvedInkusSpec | null> {
  const now = options.now ?? (() => new Date().toISOString());
  return async (agentId) => {
    const actorId = actorIdOf(agentId);
    if (!actorId) return null;
    const spec = await client.getActiveSpec(actorId);
    if (!spec) return null;
    const skills: ResolvedSkill[] = [];
    for (const ref of spec.skill_refs ?? []) {
      const skill = await client.getSkill(ref.skill_id, ref.version);
      skills.push({ skillId: ref.skill_id, version: ref.version, state: skill ? skill.status : "missing" });
    }
    let grants: GrantsReport;
    try {
      grants = classifyGrants(capabilitiesFromSpec(spec), await client.listGrants(agentId), now());
    } catch {
      grants = { known: false };
    }
    return { status: spec.status, hash: await inkusSpecHash(spec), skills, grants };
  };
}
