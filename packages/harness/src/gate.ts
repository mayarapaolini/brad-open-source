/**
 * Pre-execution gate (plan E2). Before every run the harness asks: "is the spec Inkus says is active the one that is
 * applied where this agent runs?". Anything but a clear yes stops the run BEFORE the model is called (fail-closed).
 *
 * This package stays storage- and vendor-agnostic: the gate only sees two functions the caller wires up — one that
 * resolves the active spec (the Inkus-backed one lives in `@brad/adapter-inkus`) and one that reads the hash of what is
 * applied in the provider. Neither a spec nor a hash value is ever logged or put in an error message here.
 */

export type SpecStatus = "draft" | "active" | "deprecated";

/** What the gate needs to know about the spec Inkus returned for an agent. */
export interface ResolvedSpec {
  status: SpecStatus;
  /** Canonical hash of the spec's content (not of its id or version). */
  hash: string;
}

export type GateBlockReason =
  | "inkus_unavailable" // timeout or error talking to Inkus (after the one short retry)
  | "no_active_spec" // Inkus has no spec for this agent
  | "spec_not_active" // the latest spec is draft or deprecated
  | "applied_state_unavailable" // could not read what is applied in the provider (after the one short retry)
  | "not_applied" // nothing is applied in the provider yet
  | "hash_mismatch" // what is applied is not what Inkus says is active
  | "gate_error"; // the gate itself failed: never treated as permission

export type GateDecision =
  | { allowed: true; specHash: string }
  | { allowed: false; reason: GateBlockReason; message: string; hint?: string };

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
      const spec = await attempt(() => resolveSpec(agentId));
      if (!spec.ok) {
        return {
          allowed: false,
          reason: "inkus_unavailable",
          message: `Inkus ${spec.timedOut ? "did not answer in time" : "returned an error"} after ${times(spec.tries)}; the run was stopped before calling the model.`,
        };
      }
      if (spec.value === null) {
        return { allowed: false, reason: "no_active_spec", message: "Inkus has no spec for this agent; the run was stopped before calling the model." };
      }
      if (spec.value.status !== "active") {
        return {
          allowed: false,
          reason: "spec_not_active",
          message: `The latest spec in Inkus is ${spec.value.status}, not active; the run was stopped before calling the model.`,
          hint: "A person has to activate the spec in Inkus first.",
        };
      }

      const applied = await attempt(() => appliedHash(agentId));
      if (!applied.ok) {
        return {
          allowed: false,
          reason: "applied_state_unavailable",
          message: `Could not read what is applied in the provider after ${times(applied.tries)}; the run was stopped before calling the model.`,
        };
      }
      if (applied.value === null) {
        return { allowed: false, reason: "not_applied", message: "Nothing is applied in the provider for this agent; the run was stopped before calling the model.", hint: HINT_DIFF };
      }
      if (applied.value !== spec.value.hash) {
        return {
          allowed: false,
          reason: "hash_mismatch",
          message: "What is applied in the provider differs from the active spec in Inkus; the run was stopped before calling the model.",
          hint: HINT_DIFF,
        };
      }
      return { allowed: true, specHash: spec.value.hash };
    },
  };
}
