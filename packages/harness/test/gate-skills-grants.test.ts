import { describe, expect, it } from "vitest";
import { FakeInkus, createInkusSpecResolver, inkusSpecHash, type InkusReadClient, type InkusSpecFields } from "@brad/adapter-inkus";
import { generateDraftAgents } from "@brad/agent-factory";
import { demoLifeMap, demoNow, type AgentDefinition, type ConsentGrant } from "@brad/domain";
import { FixedApprovalBroker, createSpecGate, echoTool, runTurn, summarizeGrants, type ModelAdapter, type ModelTurn, type RunTurnOptions } from "../src";

// All data is fictional: no token, URL, credential or real person.
const agent = (): AgentDefinition => generateDraftAgents(demoLifeMap).map((a) => ({ ...a, state: "approved" as const })).find((a) => a.id === "agent-family")!;

const withSkills = (refs: { skill_id: string; version: number }[], requested = ["draft_reply", "read_messages"]): InkusSpecFields => ({
  mission: "Brief the owner on the day",
  scope: "read-only",
  skill_refs: refs,
  capabilities: { brad: { requested } },
});

const grant = (capability: string, over: Partial<ConsentGrant> = {}): ConsentGrant => ({
  id: `g-${capability}`,
  agentId: agent().id,
  capability: capability as ConsentGrant["capability"],
  purpose: "fictional test grant",
  issuedAt: "2026-01-01T00:00:00-03:00",
  expiresAt: "2027-01-01T00:00:00-03:00",
  revokedAt: null,
  ...over,
});

class CountingModel implements ModelAdapter {
  calls = 0;
  async next(): Promise<ModelTurn> {
    this.calls += 1;
    return { text: "Done.", toolCalls: [] };
  }
}

async function setup(fields: InkusSpecFields) {
  const inkus = new FakeInkus();
  const actor = await inkus.createActor({ name: "Fictional Briefing", description: "test" });
  const spec = await inkus.createSpec(actor.id, fields);
  await inkus.activateSpec(spec.id);
  return { inkus, actorId: actor.id, hash: await inkusSpecHash(fields) };
}

const fast = { retryDelayMs: 0, timeoutMs: 50, sleep: async () => {} };

function run(client: InkusReadClient, actorId: string, applied: string, model: ModelAdapter, extra: Partial<RunTurnOptions> = {}) {
  const a = agent();
  const gate = createSpecGate({
    resolveSpec: createInkusSpecResolver(client, () => actorId, { now: () => demoNow }),
    appliedHash: async () => applied,
    ...fast,
  });
  return runTurn({
    agent: a,
    goal: "Brief me",
    domain: "family",
    gate,
    model,
    tools: [echoTool("draft_reply")],
    approvals: new FixedApprovalBroker("unavailable"),
    policy: { agents: [a], grants: [], boundaries: demoLifeMap.boundaries },
    now: () => demoNow,
    ...extra,
  });
}

describe("gate: skills (plan 9.2)", () => {
  it("runs when every pinned skill is active", async () => {
    const { inkus, actorId, hash } = await setup(withSkills([{ skill_id: "skill-agenda", version: 2 }]));
    inkus.skills.push({ id: "skill-agenda", version: 2, status: "active" });
    const model = new CountingModel();
    const result = await run(inkus, actorId, hash, model);
    expect(result.status).toBe("completed");
    expect(model.calls).toBe(1);
  });

  it("blocks when a pinned skill is missing, naming it, and never calls the model", async () => {
    const { inkus, actorId, hash } = await setup(withSkills([{ skill_id: "skill-agenda", version: 2 }, { skill_id: "skill-gone", version: 1 }]));
    inkus.skills.push({ id: "skill-agenda", version: 2, status: "active" });
    const model = new CountingModel();
    const result = await run(inkus, actorId, hash, model);
    expect(result.status).toBe("blocked");
    expect(result.blocked?.reason).toBe("skill_missing");
    expect(result.blocked?.message).toContain("skill-gone@1");
    expect(result.blocked?.message).not.toContain("skill-agenda");
    expect(model.calls).toBe(0);
  });

  it("treats the pinned VERSION as part of the reference: another version being active does not help", async () => {
    const { inkus, actorId, hash } = await setup(withSkills([{ skill_id: "skill-agenda", version: 1 }]));
    inkus.skills.push({ id: "skill-agenda", version: 2, status: "active" });
    const result = await run(inkus, actorId, hash, new CountingModel());
    expect(result.blocked?.reason).toBe("skill_missing");
    expect(result.blocked?.message).toContain("skill-agenda@1");
  });

  it("blocks when a pinned skill is deprecated (or still a draft), with the state in the reason", async () => {
    const { inkus, actorId, hash } = await setup(withSkills([{ skill_id: "skill-agenda", version: 2 }, { skill_id: "skill-notes", version: 1 }]));
    inkus.skills.push({ id: "skill-agenda", version: 2, status: "deprecated" }, { id: "skill-notes", version: 1, status: "draft" });
    const model = new CountingModel();
    const result = await run(inkus, actorId, hash, model);
    expect(result.status).toBe("blocked");
    expect(result.blocked?.reason).toBe("skill_not_active");
    expect(result.blocked?.message).toContain("skill-agenda@2 (deprecated)");
    expect(result.blocked?.message).toContain("skill-notes@1 (draft)");
    expect(model.calls).toBe(0);
  });

  it("a failed skill read counts as Inkus unavailable (retry, then block), never as permission", async () => {
    const { inkus, actorId, hash } = await setup(withSkills([{ skill_id: "skill-agenda", version: 2 }]));
    let reads = 0;
    const client: InkusReadClient = {
      getActiveSpec: (id) => inkus.getActiveSpec(id),
      getSkill: async () => {
        reads += 1;
        throw new Error("MCP error");
      },
      listGrants: (id) => inkus.listGrants(id),
    };
    const model = new CountingModel();
    const result = await run(client, actorId, hash, model);
    expect(result.blocked?.reason).toBe("inkus_unavailable");
    expect(reads).toBe(2);
    expect(model.calls).toBe(0);
  });

  it("includes the pinned skill references in the spec hash", async () => {
    const a = await inkusSpecHash(withSkills([{ skill_id: "skill-agenda", version: 1 }]));
    expect(await inkusSpecHash(withSkills([{ skill_id: "skill-agenda", version: 2 }]))).not.toBe(a);
    expect(await inkusSpecHash(withSkills([{ skill_id: "skill-agenda", version: 1 }]))).toBe(a);
  });
});

describe("gate: read-only client (plan 9.3)", () => {
  const WRITES = ["createSpec", "activateSpec", "createActor", "createRecord", "updateRecord", "setMyActor", "recordLearning"];

  it("touches only read methods: any attempt to reach a write method fails the test", async () => {
    const { inkus, actorId, hash } = await setup(withSkills([{ skill_id: "skill-agenda", version: 2 }]));
    inkus.skills.push({ id: "skill-agenda", version: 2, status: "active" });
    const touched = new Set<string>();
    // The fake has every write method; this proxy records every property the gate reads from it and throws on a write.
    const trap = new Proxy(inkus, {
      get(target, prop) {
        touched.add(String(prop));
        if (WRITES.includes(String(prop))) throw new Error(`the gate tried to reach a write method: ${String(prop)}`);
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as InkusReadClient;
    const result = await run(trap, actorId, hash, new CountingModel());
    expect(result.status).toBe("completed");
    expect([...touched].sort()).toEqual(["getActiveSpec", "getSkill", "listGrants"]);
    for (const name of WRITES) expect(touched.has(name)).toBe(false);
  });

  it("InkusReadClient has no write method in its type (this stops compiling if one is added)", () => {
    const read: InkusReadClient = new FakeInkus();
    // @ts-expect-error a read client cannot create specs
    void read.createSpec;
    // @ts-expect-error a read client cannot activate specs
    void read.activateSpec;
    // @ts-expect-error a read client cannot create records
    void read.createRecord;
    expect(true).toBe(true);
  });

  it("nothing is written to Inkus during a run", async () => {
    const { inkus, actorId, hash } = await setup(withSkills([]));
    const before = JSON.stringify({ specs: inkus.specs, skills: inkus.skills, grants: inkus.grants, learnings: inkus.learnings, databases: inkus.databases });
    await run(inkus, actorId, hash, new CountingModel());
    expect(JSON.stringify({ specs: inkus.specs, skills: inkus.skills, grants: inkus.grants, learnings: inkus.learnings, databases: inkus.databases })).toBe(before);
  });
});

describe("gate: grants are information, not a block (plan 9.4)", () => {
  it("shows all four states in a completed run and does NOT block for a missing grant", async () => {
    const { inkus, actorId, hash } = await setup(withSkills([]));
    inkus.grants.push(
      grant("draft_reply"), // requested and granted
      grant("create_event"), // granted but not requested
      grant("read_notes", { expiresAt: "2026-02-01T00:00:00-03:00" }), // expired
    );
    // read_messages is requested and has no grant at all.
    const model = new CountingModel();
    const result = await run(inkus, actorId, hash, model);
    expect(result.status).toBe("completed"); // a missing grant does not stop the run
    expect(model.calls).toBe(1);
    const summary = result.gate?.grants.summary ?? "";
    expect(summary).toContain("granted: draft_reply");
    expect(summary).toContain("requested but not granted: read_messages");
    expect(summary).toContain("granted but not requested: create_event");
    expect(summary).toContain("expired or revoked: read_notes");
    expect(summary).toContain("denied by the policy engine");
    expect(result.gate?.specHash).toBe(hash);
  });

  it("a revoked grant counts as revoked, and a valid one wins over an old expired one", async () => {
    const { inkus, actorId, hash } = await setup(withSkills([], ["draft_reply", "read_messages"]));
    inkus.grants.push(
      grant("draft_reply", { id: "g-old", expiresAt: "2026-02-01T00:00:00-03:00" }),
      grant("draft_reply", { id: "g-new" }),
      grant("read_messages", { revokedAt: "2026-03-01T00:00:00-03:00" }),
    );
    const result = await run(inkus, actorId, hash, new CountingModel());
    const entries = result.gate?.grants.report.known ? result.gate.grants.report.entries : [];
    expect(entries).toContainEqual({ capability: "draft_reply", state: "granted" });
    expect(entries).toContainEqual({ capability: "read_messages", state: "expired_or_revoked" });
  });

  it("shows the grant picture in a BLOCK reason too", async () => {
    const { inkus, actorId } = await setup(withSkills([]));
    inkus.grants.push(grant("draft_reply"));
    const result = await run(inkus, actorId, "a-different-hash", new CountingModel());
    expect(result.status).toBe("blocked");
    expect(result.blocked?.reason).toBe("hash_mismatch");
    expect(result.blocked?.message).toContain("Grants (information only)");
    expect(result.blocked?.message).toContain("requested but not granted: read_messages");
    expect(result.gate?.grants.report.known).toBe(true);
  });

  it("when the grant read fails the state is UNKNOWN (never ok) and the run still starts", async () => {
    const { inkus, actorId, hash } = await setup(withSkills([]));
    const client: InkusReadClient = {
      getActiveSpec: (id) => inkus.getActiveSpec(id),
      getSkill: (id, v) => inkus.getSkill(id, v),
      listGrants: async () => {
        throw new Error("grants unavailable");
      },
    };
    const model = new CountingModel();
    const result = await run(client, actorId, hash, model);
    expect(result.status).toBe("completed");
    expect(model.calls).toBe(1);
    expect(result.gate?.grants.report).toEqual({ known: false });
    expect(result.gate?.grants.summary).toContain("unknown");
    expect(result.gate?.grants.summary).not.toMatch(/granted: \w/);
  });

  it("when Inkus is down the grants are also reported as unknown in the block reason", async () => {
    const down: InkusReadClient = {
      getActiveSpec: async () => {
        throw new Error("MCP transport closed");
      },
      getSkill: async () => null,
      listGrants: async () => [],
    };
    const result = await run(down, "actor-x", "h", new CountingModel());
    expect(result.blocked?.reason).toBe("inkus_unavailable");
    expect(result.blocked?.message).toContain("Grants: unknown");
  });

  it("summarizeGrants never calls an agent without any grant 'ok'", () => {
    expect(summarizeGrants({ known: true, entries: [{ capability: "read_messages", state: "requested_not_granted" }] })).toMatch(
      /requested but not granted: read_messages.*denied by the policy engine/,
    );
    expect(summarizeGrants({ known: true, entries: [] })).toContain("granted: none");
  });
});
