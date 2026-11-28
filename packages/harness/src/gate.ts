/**
 * Pre-execution gate (plan E2). Before every run the harness asks: "is the spec Inkus says is active the one that is
 * applied where this agent runs?". Anything but a clear yes stops the run BEFORE the model is called (fail-closed).
 *
 * This package stays storage- and vendor-agnostic: the gate only sees two functions the caller wires up — one that
 * resolves the active spec (the Inkus-backed one lives in `@brad/adapter-inkus`) and one that reads the hash of what is
 * applied in the provider. Neither a spec nor a hash value is ever logged or put in an error message here.
 */

export type SpecStatus = "draft" | "active" | "deprecated";

export type SkillState = "active" | "draft" | "deprecated" | "missing";
export type GrantState = "granted" | "requested_not_granted" | "granted_not_requested" | "expired_or_revoked";

/** The grant picture for the agent. `known: false` means the read failed: shown as "unknown", never as ok. */
export type GrantsReport = { known: true; entries: { capability: string; state: GrantState }[] } | { known: false };

/** What the gate needs to know about the spec Inkus returned for an agent. */
export interface ResolvedSpec {
  status: SpecStatus;
  /** Canonical hash of the spec's content (not of its id or version). */
  hash: string;
  /** The skills the spec pins, with their state in Inkus. Every one must be active. */
  skills: { skillId: string; version: number; state: SkillState }[];
  /** Informational only: grants never block a run here (the policy engine decides permissions at run time). */
  grants: GrantsReport;
}

export type GateBlockReason =
  | "inkus_unavailable" // timeout or error talking to Inkus (after the one short retry)
  | "no_active_spec" // Inkus has no spec for this agent
  | "spec_not_active" // the latest spec is draft or deprecated
  | "skill_missing" // the spec pins a skill (and version) that does not exist in Inkus
  | "skill_not_active" // a pinned skill is draft or deprecated
  | "applied_state_unavailable" // could not read what is applied in the provider (after the one short retry)
  | "not_applied" // nothing is applied in the provider yet
  | "hash_mismatch" // what is applied is not what Inkus says is active
  | "gate_error"; // the gate itself failed: never treated as permission

/** Grants are information, never a reason to block. `summary` is the text shown with the decision. */
export interface GrantsInfo {
  report: GrantsReport;
  summary: string;
}

export type GateDecision =
  | { allowed: true; specHash: string; grants: GrantsInfo }
  | { allowed: false; reason: GateBlockReason; message: string; hint?: string; grants: GrantsInfo };

const list = (names: string[]): string => (names.length ? names.join(", ") : "none");

/**
 * One line with the grant state per capability (plan 9.4). It states a fact; it does not block, and it does not say the
 * agent "can" do anything: whoever decides an action is the policy engine.
 */
export function summarizeGrants(report: GrantsReport): string {
  if (!report.known) return "Grants: unknown (could not read them). Not a reason to block; the policy engine decides each action.";
  const of = (state: GrantState) => report.entries.filter((e) => e.state === state).map((e) => e.capability);
  const missing = of("requested_not_granted");
  return (
    `Grants (information only): granted: ${list(of("granted"))}; requested but not granted: ${list(missing)}; ` +
    `granted but not requested: ${list(of("granted_not_requested"))}; expired or revoked: ${list(of("expired_or_revoked"))}.` +
    (missing.length ? " Actions that depend on the ungranted capabilities will be denied by the policy engine." : "")
  );
}

/** Anything that can say yes or no before a run. `runTurn` requires one: there is no permissive default. */
export interface ExecutionGate {
  check(agentId: string): Promise<GateDecision>;
}

export interface SpecGateOptions {
  /** The active spec for the agent, `null` when there is none. Rejecting means "Inkus is unavailable". */
  resolveSpec(agentId: string): Promise<ResolvedSpec | null>;
  /** The hash of what is applied in the provider, `null` when nothing is applied. */
  appliedHash(agentId: string): Promise<string | null>;
  /** Extra attempts after the first failure of either call (decision 5: one short retry, no cache). Default 1. */
  retries?: number;
  /** Pause before a retry. Default 200 ms. */
  retryDelayMs?: number;
  /** Per-attempt limit; a call that takes longer counts as a failure. Default 5000 ms. */
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

class GateTimeout extends Error {
  constructor() {
    super("timeout");
    this.name = "GateTimeout";
  }
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new GateTimeout()), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const HINT_DIFF = "Run `brad diff` to see what differs between Inkus and the provider.";

/**
 * The gate for a spec controlled in Inkus. No result is cached: every call asks again, so a spec deactivated or an
 * applied state changed since the last run is seen on the very next one.
 */
export function createSpecGate(options: SpecGateOptions): ExecutionGate {
  const { resolveSpec, appliedHash } = options;
  const retries = Math.max(0, options.retries ?? 1);
  const retryDelayMs = options.retryDelayMs ?? 200;
  const timeoutMs = options.timeoutMs ?? 5000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  async function attempt<T>(call: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; timedOut: boolean; tries: number }> {
    let timedOut = false;
    for (let tries = 1; tries <= retries + 1; tries++) {
      try {
        return { ok: true, value: await withTimeout(call(), timeoutMs) };
      } catch (error) {
        timedOut = error instanceof GateTimeout;
        if (tries <= retries) await sleep(retryDelayMs);
        else return { ok: false, timedOut, tries };
      }
    }
    return { ok: false, timedOut, tries: retries + 1 };
  }

  const times = (n: number) => `${n} attempt${n === 1 ? "" : "s"}`;

  return {
    async check(agentId) {
      const unknown: GrantsInfo = { report: { known: false }, summary: summarizeGrants({ known: false }) };
      const block = (reason: GateBlockReason, message: string, grants: GrantsInfo, hint?: string): GateDecision => ({
        allowed: false,
        reason,
        message: `${message} ${grants.summary}`,
        ...(hint ? { hint } : {}),
        grants,
      });

      const spec = await attempt(() => resolveSpec(agentId));
      if (!spec.ok) {
        return block(
          "inkus_unavailable",
          `Inkus ${spec.timedOut ? "did not answer in time" : "returned an error"} after ${times(spec.tries)}; the run was stopped before calling the model.`,
          unknown,
        );
      }
      if (spec.value === null) {
        return block("no_active_spec", "Inkus has no spec for this agent; the run was stopped before calling the model.", unknown);
      }
      const grants: GrantsInfo = { report: spec.value.grants, summary: summarizeGrants(spec.value.grants) };
      if (spec.value.status !== "active") {
        return block(
          "spec_not_active",
          `The latest spec in Inkus is ${spec.value.status}, not active; the run was stopped before calling the model.`,
          grants,
          "A person has to activate the spec in Inkus first.",
        );
      }

      // Every skill the spec pins must be active, at the pinned version. Missing or not active stops the run.
      const missing = spec.value.skills.filter((s) => s.state === "missing");
      if (missing.length > 0) {
        return block(
          "skill_missing",
          `The spec pins ${missing.length === 1 ? "a skill" : "skills"} that ${missing.length === 1 ? "does" : "do"} not exist in Inkus: ${missing.map((s) => `${s.skillId}@${s.version}`).join(", ")}; the run was stopped before calling the model.`,
          grants,
        );
      }
      const inactive = spec.value.skills.filter((s) => s.state !== "active");
      if (inactive.length > 0) {
        return block(
          "skill_not_active",
          `A pinned skill is not active: ${inactive.map((s) => `${s.skillId}@${s.version} (${s.state})`).join(", ")}; the run was stopped before calling the model.`,
          grants,
          "A person has to update the skill reference or activate the skill in Inkus first.",
        );
      }

      const applied = await attempt(() => appliedHash(agentId));
      if (!applied.ok) {
        return block(
          "applied_state_unavailable",
          `Could not read what is applied in the provider after ${times(applied.tries)}; the run was stopped before calling the model.`,
          grants,
        );
      }
      if (applied.value === null) {
        return block("not_applied", "Nothing is applied in the provider for this agent; the run was stopped before calling the model.", grants, HINT_DIFF);
      }
      if (applied.value !== spec.value.hash) {
        return block(
          "hash_mismatch",
          "What is applied in the provider differs from the active spec in Inkus; the run was stopped before calling the model.",
          grants,
          HINT_DIFF,
        );
      }
      return { allowed: true, specHash: spec.value.hash, grants };
    },
  };
}
