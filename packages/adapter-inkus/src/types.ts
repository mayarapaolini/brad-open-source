import type { ConsentGrant } from "@brad/domain";

/** Shapes used by Inkus' MCP tools (only the fields Brad reads or writes). */
export interface InkusActor {
  id: string;
  name: string;
  type: "human" | "ai" | "automation" | "integration" | "system";
  description?: string | null;
}

/** A skill the agent uses, pinned to a version (skills are separate items in Inkus, shared by agents). */
export interface InkusSkillRef {
  skill_id: string;
  version: number;
}

export interface InkusSkill {
  id: string;
  version: number;
  status: "draft" | "active" | "deprecated";
}

export interface InkusSpecFields {
  /** Skills the spec references, by id and pinned version. */
  skill_refs?: InkusSkillRef[] | null;
  mission?: string | null;
  scope?: string | null;
  responsibilities?: string[] | null;
  prompt?: string | null;
  allowed_tools?: string[] | null;
  capabilities?: Record<string, unknown> | null;
  knowledge_domains?: string[] | null;
  model?: string | null;
  temperature?: number | null;
}

export interface InkusSpec extends InkusSpecFields {
  id: string;
  actor_id: string;
  version: number;
  status: "draft" | "active" | "deprecated";
}

/** A row of an Inkus structured database, keyed by field name. */
export interface InkusDatabaseRecord {
  id: string;
  fields: Record<string, unknown>;
  created_at?: string;
  updated_at?: string;
}

/** Shape of a row Inkus' `agent_learnings` table (PR #130) exposes over MCP. */
export interface InkusLearningEvent {
  id: string;
  kind: "correction" | "preference" | "decision";
  content: string;
  evidence: string;
  context?: string | null;
  domain?: string | null;
  created_at: string;
}

export interface InkusRecordLearningInput {
  kind: "correction" | "preference" | "decision";
  content: string;
  evidence: string;
  context?: string | null;
  domain?: string | null;
}

export interface InkusRecallLearningsQuery {
  domain?: string | null;
  limit?: number;
}

/**
 * What the pre-execution gate (and, later, `brad diff`) may call: reads only. There is no write method on this type, so
 * nothing that writes to Inkus can be reached through it (plan section 9.3). It is built with the read token.
 */
export interface InkusReadClient {
  /** The active spec, or the latest draft/deprecated one when none is active; null when the actor has no spec. */
  getActiveSpec(actorId: string): Promise<InkusSpec | null>;
  /** The pinned version of a skill, or null when it does not exist. */
  getSkill(skillId: string, version: number): Promise<InkusSkill | null>;
  /** The consent grants of an agent. Informational for the gate: it never blocks a run because of them. */
  listGrants(agentId: string): Promise<ConsentGrant[]>;
}

/** The operations Brad needs from Inkus. The MCP client and the test fake both implement it. */
export interface InkusClient {
  listActors(): Promise<InkusActor[]>;
  /** The active spec, or the latest draft when none is active; null when the actor has no spec. */
  getActiveSpec(actorId: string): Promise<InkusSpec | null>;
  createActor(input: { name: string; description: string }): Promise<InkusActor>;
  /** Creates a new draft version; Inkus never overwrites an existing one. */
  createSpec(actorId: string, fields: InkusSpecFields): Promise<InkusSpec>;
  activateSpec(specId: string): Promise<void>;
  listRecords(databaseId: string): Promise<InkusDatabaseRecord[]>;
  /** The idempotency key makes a retried push create the row once. */
  createRecord(databaseId: string, fields: Record<string, unknown>, idempotencyKey?: string): Promise<InkusDatabaseRecord>;
  updateRecord(recordId: string, fields: Record<string, unknown>): Promise<void>;
  /**
   * Binds the current token to `actorId` in Inkus. `recordLearning`/`recallLearnings` require
   * this to have been called at least once for the token the client connects with — Inkus
   * always records/recalls learnings for the actor the token is bound to, never one named in
   * the call's own arguments (see ADR-0006). A one-time setup step, not part of every sync.
   */
  setMyActor(actorId: string): Promise<void>;
  /** Records a learning event for the actor the token is bound to (see `setMyActor`). */
  recordLearning(input: InkusRecordLearningInput): Promise<{ learningId: string; duplicate: boolean }>;
  /** Recalls active learning events for the actor the token is bound to, most recent first. */
  recallLearnings(query: InkusRecallLearningsQuery): Promise<InkusLearningEvent[]>;
}
