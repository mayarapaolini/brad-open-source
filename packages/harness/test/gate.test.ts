import { describe, expect, it } from "vitest";
import { FakeInkus, createInkusSpecResolver, inkusSpecHash, type InkusReadClient, type InkusSpecFields } from "@brad/adapter-inkus";
import { generateDraftAgents } from "@brad/agent-factory";
import { demoGrants, demoLifeMap, demoNow, type AgentDefinition } from "@brad/domain";
import { FixedApprovalBroker, createSpecGate, echoTool, runTurn, type ExecutionGate, type ModelAdapter, type ModelTurn, type RunTurnOptions } from "../src";

// All data below is fictional. No token, URL or credential appears in this file.
const FIELDS: InkusSpecFields = { mission: "Brief the owner on the day", scope: "read-only", allowed_tools: ["read_notes"], model: "fictional-model" };
const OTHER: InkusSpecFields = { ...FIELDS, mission: "Brief the owner and also reorganise the calendar" };

const agent = (): AgentDefinition => {
  const all = generateDraftAgents(demoLifeMap).map((a) => ({ ...a, state: "approved" as const }));
  return all.find((a) => a.id === "agent-family")!;
};

/** A model that counts how many times it is called, to prove a blocked run never reaches it. */
class CountingModel implements ModelAdapter {
  calls = 0;
  async next(): Promise<ModelTurn> {
    this.calls += 1;
    return { text: "Done.", toolCalls: [] };
  }
}

function options(gate: ExecutionGate, model: ModelAdapter): RunTurnOptions {
  const a = agent();
  return {
    agent: a,
    goal: "Brief me",
    domain: "family",
    gate,
    model,
    tools: [echoTool("draft_reply")],
    approvals: new FixedApprovalBroker("unavailable"),
    policy: { agents: [a], grants: demoGrants, boundaries: demoLifeMap.boundaries },
    now: () => demoNow,
  };
}

/** A fake Inkus with one actor; `statusOf` leaves the spec as a draft, or activates it. */
async function inkusWith(fields: InkusSpecFields, activate: boolean) {
  const inkus = new FakeInkus();
  const actor = await inkus.createActor({ name: "Fictional Briefing", description: "test" });
  const spec = await inkus.createSpec(actor.id, fields);
  if (activate) await inkus.activateSpec(spec.id);
  return { inkus, actorId: actor.id };
}

const fast = { retryDelayMs: 0, timeoutMs: 50, sleep: async () => {} };

/** A read client for tests: only `getActiveSpec` is interesting, the rest answers "nothing". */
function readClient(partial: Pick<InkusReadClient, "getActiveSpec"> & Partial<InkusReadClient>): InkusReadClient {
  return { getSkill: async () => null, listGrants: async () => [], ...partial };
}

const allow: ExecutionGate = {
  check: async () => ({ allowed: true, specHash: "x", grants: { report: { known: false }, summary: "Grants: unknown" } }),
};

function gateFor(client: InkusReadClient, actorId: string, applied: () => Promise<string | null>, extra: object = {}) {
  return createSpecGate({
    resolveSpec: createInkusSpecResolver(client, () => actorId),
    appliedHash: applied,
    ...fast,
    ...extra,
  });
}

describe("runTurn gate (E2)", () => {
  it("runs when the spec is active and the applied hash is the same", async () => {
    const { inkus, actorId } = await inkusWith(FIELDS, true);
    const model = new CountingModel();
    const result = await runTurn(options(gateFor(inkus, actorId, async () => inkusSpecHash(FIELDS)), model));
    expect(result.status).toBe("completed");
    expect(result.blocked).toBeUndefined();
    expect(model.calls).toBe(1);
  });

  it("blocks when Inkus is down: status blocked, zero model calls, and the reason says so", async () => {
    let asked = 0;
    const down = {
      async getActiveSpec() {
        asked += 1;
        throw new Error("MCP transport closed");
      },
    };
    const model = new CountingModel();
    const result = await runTurn(options(gateFor(readClient(down), "actor-x", async () => "h"), model));
    expect(result.status).toBe("blocked");
    expect(result.blocked?.reason).toBe("inkus_unavailable");
    expect(result.blocked?.message).toMatch(/Inkus returned an error after 2 attempts/);
    expect(result.finalText).toBeNull();
    expect(result.steps).toEqual([]);
    expect(model.calls).toBe(0);
    expect(asked).toBe(2); // one short retry, then block
  });

  it("treats a timeout as Inkus unavailable, with the retry, and still never calls the model", async () => {
    let asked = 0;
    const hanging = {
      getActiveSpec: () => {
        asked += 1;
        return new Promise<never>(() => {});
      },
    };
    const model = new CountingModel();
    const result = await runTurn(options(gateFor(readClient(hanging), "actor-x", async () => "h", { timeoutMs: 5 }), model));
    expect(result.status).toBe("blocked");
    expect(result.blocked?.reason).toBe("inkus_unavailable");
    expect(result.blocked?.message).toMatch(/did not answer in time after 2 attempts/);
    expect(asked).toBe(2);
    expect(model.calls).toBe(0);
  });

  it("recovers on the short retry (a single blip does not block), without caching the answer", async () => {
    const { inkus, actorId } = await inkusWith(FIELDS, true);
    let n = 0;
    const flaky = {
      async getActiveSpec(id: string) {
        n += 1;
        if (n === 1) throw new Error("blip");
        return inkus.getActiveSpec(id);
      },
    };
    const model = new CountingModel();
    const gate = gateFor(readClient(flaky), actorId, async () => inkusSpecHash(FIELDS));
    expect((await runTurn(options(gate, model))).status).toBe("completed");
    const before = n;
    await runTurn(options(gate, model));
    expect(n).toBe(before + 1); // the next run asks Inkus again: no cached decision
  });

  it("blocks a spec that is still a draft", async () => {
    const { inkus, actorId } = await inkusWith(FIELDS, false);
    const model = new CountingModel();
    const result = await runTurn(options(gateFor(inkus, actorId, async () => inkusSpecHash(FIELDS)), model));
    expect(result.status).toBe("blocked");
    expect(result.blocked?.reason).toBe("spec_not_active");
    expect(result.blocked?.message).toMatch(/draft/);
    expect(model.calls).toBe(0);
  });

  it("blocks a deprecated spec", async () => {
    const { inkus, actorId } = await inkusWith(FIELDS, true);
    for (const spec of inkus.specs) spec.status = "deprecated"; // retired, and nothing newer is active
    const model = new CountingModel();
    const result = await runTurn(options(gateFor(inkus, actorId, async () => inkusSpecHash(FIELDS)), model));
    expect(result.blocked?.reason).toBe("spec_not_active");
    expect(result.blocked?.message).toMatch(/deprecated/);
    expect(model.calls).toBe(0);
  });

  it("blocks when the agent has no spec in Inkus (or no Inkus actor at all)", async () => {
    const inkus = new FakeInkus();
    const actor = await inkus.createActor({ name: "Empty", description: "test" });
    const model = new CountingModel();
    const noSpec = await runTurn(options(gateFor(inkus, actor.id, async () => "h"), model));
    expect(noSpec.blocked?.reason).toBe("no_active_spec");
    const noActor = await runTurn(
      options(createSpecGate({ resolveSpec: createInkusSpecResolver(inkus, () => undefined), appliedHash: async () => "h", ...fast }), model),
    );
    expect(noActor.blocked?.reason).toBe("no_active_spec");
    expect(model.calls).toBe(0);
  });

  it("blocks on a hash mismatch and points to `brad diff`", async () => {
    const { inkus, actorId } = await inkusWith(FIELDS, true);
    const model = new CountingModel();
    const result = await runTurn(options(gateFor(inkus, actorId, async () => inkusSpecHash(OTHER)), model));
    expect(result.status).toBe("blocked");
    expect(result.blocked?.reason).toBe("hash_mismatch");
    expect(result.blocked?.hint).toContain("brad diff");
    expect(model.calls).toBe(0);
  });

  it("blocks when nothing is applied yet, or the applied state cannot be read", async () => {
    const { inkus, actorId } = await inkusWith(FIELDS, true);
    const model = new CountingModel();
    const none = await runTurn(options(gateFor(inkus, actorId, async () => null), model));
    expect(none.blocked?.reason).toBe("not_applied");
    expect(none.blocked?.hint).toContain("brad diff");
    const broken = await runTurn(
      options(
        gateFor(inkus, actorId, async () => {
          throw new Error("provider offline");
        }),
        model,
      ),
    );
    expect(broken.blocked?.reason).toBe("applied_state_unavailable");
    expect(model.calls).toBe(0);
  });

  it("never leaks the error text, the spec content or a hash into the block message", async () => {
    const down = {
      async getActiveSpec(): Promise<never> {
        throw new Error("https://inkus.example/mcp?token=FICTIONAL-SECRET failed");
      },
    };
    const result = await runTurn(options(gateFor(readClient(down), "actor-x", async () => "h"), new CountingModel()));
    const text = JSON.stringify(result.blocked);
    expect(text).not.toMatch(/FICTIONAL-SECRET|inkus\.example|token/i);
    const { inkus, actorId } = await inkusWith(FIELDS, true);
    const mismatch = await runTurn(options(gateFor(inkus, actorId, async () => inkusSpecHash(OTHER)), new CountingModel()));
    expect(JSON.stringify(mismatch.blocked)).not.toContain(await inkusSpecHash(FIELDS));
    expect(JSON.stringify(mismatch.blocked)).not.toContain(FIELDS.mission as string);
  });

  it("fails closed when the gate itself throws", async () => {
    const model = new CountingModel();
    const broken: ExecutionGate = {
      async check() {
        throw new Error("boom");
      },
    };
    const result = await runTurn(options(broken, model));
    expect(result.status).toBe("blocked");
    expect(result.blocked?.reason).toBe("gate_error");
    expect(model.calls).toBe(0);
  });

  it("only an explicit allowed:true lets a run start", async () => {
    const model = new CountingModel();
    const vague = { check: async () => ({}) } as unknown as ExecutionGate;
    const result = await runTurn(options(vague, model));
    expect(result.status).toBe("blocked");
    expect(model.calls).toBe(0);
  });

  it("refuses to run at all when no gate is passed (no permissive default)", async () => {
    const model = new CountingModel();
    const withoutGate: Partial<RunTurnOptions> = options(allow, model);
    delete withoutGate.gate;
    await expect(runTurn(withoutGate as RunTurnOptions)).rejects.toThrow(/requires a `gate`/);
    // @ts-expect-error `gate` is required: this line stops compiling the day it becomes optional.
    void (() => runTurn({ ...options(allow, model), gate: undefined }));
    await expect(runTurn({ ...withoutGate, gate: undefined } as unknown as RunTurnOptions)).rejects.toThrow(/requires a `gate`/);
    expect(model.calls).toBe(0);
  });
});

describe("inkusSpecHash", () => {
  it("depends on the content only: same content, new version or missing-vs-null field → same hash", async () => {
    const a = await inkusSpecHash(FIELDS);
    expect(await inkusSpecHash({ ...FIELDS })).toBe(a);
    expect(await inkusSpecHash({ ...FIELDS, temperature: null, prompt: undefined })).toBe(a);
    expect(await inkusSpecHash(OTHER)).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});
