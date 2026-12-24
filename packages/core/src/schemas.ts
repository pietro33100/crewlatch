// SPDX-License-Identifier: Apache-2.0
// zod schemas: room settings and .crewlatch.json, the task spec (spec §5), and
// every command payload. Payloads are strict: unknown keys are refused.
import { z } from "zod";
import { LIMITS } from "./limits.js";
import { normalizePath, type ParseResult, parsePattern } from "./patterns.js";

// Keys of Object.prototype. Ids become record keys, so these are refused
// outright (and every lookup also goes through Object.hasOwn).
const PROTO_KEYS: ReadonlySet<string> = new Set([
  "constructor",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "toString",
  "valueOf",
]);
const notProto = (s: string): boolean => !PROTO_KEYS.has(s);

/** Member, agent and room ids: assigned by the relay. */
export const IdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
  .refine(notProto);
/** Task ids: lowercase slugs, also used in branch names (`task/<id>`). */
export const TaskIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
  .refine(notProto);
/** Display names and machine labels (§12): 1–32 of `[A-Za-z0-9 ._-]`, no outer spaces. */
export const NameSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]{0,30}[A-Za-z0-9._-])?$/);
export const ContractNameSchema = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/)
  .refine(notProto);
export const LeaseIdSchema = z.string().regex(/^L[0-9]{1,15}$/);
/** A git branch name, restricted to a safe subset. */
export const BranchSchema = z
  .string()
  .max(200)
  .regex(/^(?![-/.])(?!.*\.\.)(?!.*\/\/)(?!.*[/.]$)(?!.*\.lock$)[A-Za-z0-9._/-]+$/);
export const ShaSchema = z.string().regex(/^[0-9a-f]{7,64}$/);
/** A whole commit id (SHA-1 or SHA-256): no two commits share one. */
export const CommitSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const VersionLabelSchema = z.string().regex(/^[0-9A-Za-z.+-]{1,32}$/);

const fromParse = (fn: (s: string) => ParseResult) =>
  z.string().transform((s, ctx) => {
    const r = fn(s);
    if (r.ok) return r.value;
    ctx.issues.push({ code: "custom", message: r.reason, input: s });
    return z.NEVER;
  });
/** A lease pattern: exact path or `dir/**`, normalized (ADR 0007). */
export const PatternSchema = fromParse(parsePattern);
/** A repo-relative file path, normalized. */
export const PathSchema = fromParse(normalizePath);

const uniq = <T>(a: T[]): T[] => [...new Set(a)];

/** `path#Symbol` or just `path`, with the path repo-relative. */
export const PointerSchema = z
  .string()
  .max(600)
  .transform((s, ctx) => {
    const hash = s.indexOf("#");
    const path = normalizePath(hash < 0 ? s : s.slice(0, hash));
    const symbol = hash < 0 ? null : s.slice(hash + 1);
    if (!path.ok || (symbol !== null && !/^[A-Za-z_$][A-Za-z0-9_$.]{0,99}$/.test(symbol))) {
      ctx.issues.push({ code: "custom", message: "invalid pointer", input: s });
      return z.NEVER;
    }
    return symbol === null ? path.value : `${path.value}#${symbol}`;
  });

// ---------------------------------------------------------------- settings

const minutes = (max: number) => z.number().int().min(1).max(max);
const SharedPathsSchema = z.array(PatternSchema).max(100).transform(uniq);

export const EDIT_POLICIES = ["open", "auto-lease", "strict"] as const;

/** Room settings with the spec's defaults, A9 (case_insensitive) and A13 (grace 30). */
export const RoomSettingsSchema = z.strictObject({
  integration_branch: BranchSchema.default("hack/main"),
  shared_paths: SharedPathsSchema.default([]),
  edit_policy: z.enum(EDIT_POLICIES).default("auto-lease"),
  lease_ttl_min: minutes(1440).default(30),
  abandon_grace_min: minutes(1440).default(30),
  /** Chosen at room creation; it can't change afterwards. */
  case_insensitive: z.boolean().default(true),
  slot_ttl_min: minutes(120).default(10),
});
export type RoomSettings = z.output<typeof RoomSettingsSchema>;
export type RoomSettingsInput = z.input<typeof RoomSettingsSchema>;

/** A partial update: no defaults, so absent keys stay as they are. */
export const SettingsPatchSchema = z.strictObject({
  integration_branch: BranchSchema.optional(),
  shared_paths: SharedPathsSchema.optional(),
  edit_policy: z.enum(EDIT_POLICIES).optional(),
  lease_ttl_min: minutes(1440).optional(),
  abandon_grace_min: minutes(1440).optional(),
  case_insensitive: z.boolean().optional(),
  slot_ttl_min: minutes(120).optional(),
});

/** What the pre-commit guard does about files someone else has leased (A20). */
const GuardSchema = z.object({
  agents: z.enum(["block", "warn"]).default("block"),
  people: z.enum(["block", "warn"]).default("warn"),
});

/**
 * `.crewlatch.json` at the repo root: committed, no secrets (spec §5). A team
 * doesn't update all at once, so a setting that only a newer version knows is
 * left out here, and doesn't turn Crewlatch off. `unknownSettings` finds those.
 */
export const CrewlatchJsonSchema = z.object({
  ...RoomSettingsSchema.shape,
  relay: z
    .string()
    .max(300)
    .regex(
      /^(?:wss:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?|ws:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?)(?:\/[A-Za-z0-9._~/-]*)?$/,
    ),
  room: IdSchema,
  test_cmd: z.string().min(1).max(LIMITS.summary).optional(),
  guard: GuardSchema.prefault({}),
});
export type CrewlatchJson = z.output<typeof CrewlatchJsonSchema>;

/** Settings that this version doesn't know, by name: a typo, or from a newer version. */
export const unknownSettings = (raw: unknown): Map<string, unknown> => {
  const found = new Map<string, unknown>();
  const look = (o: unknown, known: object, at: string): void => {
    if (typeof o !== "object" || o === null || Array.isArray(o)) return;
    for (const [k, v] of Object.entries(o)) if (!Object.hasOwn(known, k)) found.set(at + k, v);
  };
  look(raw, CrewlatchJsonSchema.shape, "");
  look((raw as { guard?: unknown } | null)?.guard, GuardSchema.shape, "guard.");
  return found;
};

// ------------------------------------------------------------------- tasks

export const TASK_SIZES = ["S", "M", "L"] as const;

/** One entry of tasks.yaml (spec §5). `done_when` is stored as data only (A10). */
export const TaskSpecSchema = z.strictObject({
  id: TaskIdSchema,
  title: z.string().min(1).max(200),
  goal: z.string().min(1).max(LIMITS.summary),
  done_when: z.string().min(1).max(LIMITS.summary),
  touches: z.array(PatternSchema).max(LIMITS.touches).transform(uniq).default([]),
  depends_on: z.array(TaskIdSchema).max(LIMITS.dependsOn).transform(uniq).default([]),
  contracts_in: z.array(ContractNameSchema).max(20).transform(uniq).default([]),
  contracts_out: z.array(ContractNameSchema).max(20).transform(uniq).default([]),
  size: z.enum(TASK_SIZES).default("M"),
  priority: z.number().int().min(0).max(3).default(1),
  notes: z.string().max(LIMITS.notes).nullable().default(null),
});
export type TaskSpec = z.output<typeof TaskSpecSchema>;
export type TaskSpecInput = z.input<typeof TaskSpecSchema>;
export const TASK_SPEC_KEYS = Object.keys(TaskSpecSchema.shape) as Array<keyof TaskSpec>;

// ---------------------------------------------------------------- messages

/** Types a peer may send. The rest are reserved for the room itself. */
export const PEER_MESSAGE_TYPES = [
  "question",
  "answer",
  "heads_up",
  "blocked",
  "unblocked",
  "done",
] as const;
export const SYSTEM_MESSAGE_TYPES = ["contract_changed", "rebase_needed", "system"] as const;
export const PRIORITIES = ["low", "normal", "urgent"] as const;

export type Recipient =
  | { kind: "all" }
  | { kind: "agent"; name: string }
  | { kind: "member"; id: string }
  | { kind: "task"; id: string }
  | { kind: "path"; pattern: string };

export const RecipientSchema = z
  .string()
  .max(600)
  .transform((s, ctx): Recipient => {
    if (s === "all") return { kind: "all" };
    const colon = s.indexOf(":");
    const kind = colon < 0 ? "" : s.slice(0, colon);
    const rest = s.slice(colon + 1);
    const ok = (r: Recipient): Recipient => r;
    if (kind === "agent" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(rest)) return ok({ kind, name: rest });
    if (kind === "member" && IdSchema.safeParse(rest).success) return ok({ kind, id: rest });
    if (kind === "task" && TaskIdSchema.safeParse(rest).success) return ok({ kind, id: rest });
    if (kind === "path") {
      const p = parsePattern(rest);
      if (p.ok) return { kind, pattern: p.value };
    }
    ctx.issues.push({ code: "custom", message: "invalid recipient", input: s });
    return z.NEVER;
  });

const RefsSchema = z.strictObject({
  tasks: z.array(TaskIdSchema).max(LIMITS.refs).transform(uniq).default([]),
  paths: z.array(PatternSchema).max(LIMITS.refs).transform(uniq).default([]),
  contracts: z.array(ContractNameSchema).max(LIMITS.refs).transform(uniq).default([]),
});

// ---------------------------------------------------------------- commands

const empty = z.strictObject({});
const note = z.string().max(LIMITS.notes).optional();

export const CommandSchemas = {
  // System (the relay itself).
  room_create: z.strictObject({
    room_id: IdSchema,
    settings: RoomSettingsSchema,
    admin: z.strictObject({ member_id: IdSchema, name: NameSchema }),
  }),
  member_join: z.strictObject({
    member_id: IdSchema,
    name: NameSchema,
    role: z.enum(["admin", "member"]).default("member"),
  }),
  agent_connect: z.strictObject({
    agent_id: IdSchema,
    member_id: IdSchema,
    machine_label: NameSchema,
    cc_version: VersionLabelSchema.optional(),
    branch: BranchSchema.optional(),
  }),
  agent_disconnect: z.strictObject({ agent_id: IdSchema }),
  tick: empty,

  // Admin.
  member_revoke: z.strictObject({ member_id: IdSchema }),
  settings_update: z.strictObject({ settings: SettingsPatchSchema }),
  room_pause: empty,
  room_resume: empty,
  task_import: z.strictObject({
    tasks: z.array(TaskSpecSchema).min(1).max(LIMITS.tasks),
    approve: z.boolean().default(false),
  }),
  task_approve: z.strictObject({
    ids: z.array(TaskIdSchema).min(1).max(LIMITS.idsPerCommand).transform(uniq),
  }),
  task_cancel: z.strictObject({ id: TaskIdSchema }),
  slot_reorder: z.strictObject({ queue: z.array(TaskIdSchema).max(LIMITS.tasks) }),

  // Agents.
  agent_status: z.strictObject({
    status: z.enum(["online", "busy", "idle"]),
    branch: BranchSchema.optional(),
  }),
  agent_offline: empty,
  claim_task: z.strictObject({
    id: TaskIdSchema.optional(),
    recent_paths: z.array(PathSchema).max(LIMITS.recentPaths).default([]),
  }),
  task_update: z.strictObject({
    id: TaskIdSchema,
    action: z.enum(["progress", "blocked", "unblocked", "release", "submit"]),
    note,
  }),
  lease_acquire: z.strictObject({
    patterns: z.array(PatternSchema).min(1).max(LIMITS.patternsPerLease).transform(uniq),
    mode: z.enum(["exclusive", "shared"]),
    minutes: minutes(1440).optional(),
    task: TaskIdSchema.optional(),
    auto: z.boolean().default(false),
  }),
  lease_renew: z.strictObject({
    lease_ids: z.array(LeaseIdSchema).min(1).max(LIMITS.idsPerCommand).transform(uniq),
    minutes: minutes(1440).optional(),
  }),
  lease_release: z.strictObject({
    lease_ids: z.array(LeaseIdSchema).min(1).max(LIMITS.idsPerCommand).transform(uniq),
  }),
  slot_report_merged: z.strictObject({
    task_id: TaskIdSchema,
    sha: ShaSchema,
    files: z.array(PathSchema).max(LIMITS.mergedFiles).transform(uniq),
  }),
  slot_bounce: z.strictObject({
    task_id: TaskIdSchema,
    reason: z.enum(["conflict", "tests", "other"]),
    note,
  }),
  slot_renew: z.strictObject({ task_id: TaskIdSchema }),
  contract_publish: z.strictObject({
    name: ContractNameSchema,
    summary: z.string().min(1).max(LIMITS.summary),
    pointer: PointerSchema,
    task: TaskIdSchema.optional(),
  }),
  contract_subscribe: z.strictObject({ name: ContractNameSchema }),

  // Any member or agent.
  send: z.strictObject({
    to: RecipientSchema,
    type: z.enum(PEER_MESSAGE_TYPES),
    text: z.string().min(1).max(LIMITS.text),
    priority: z.enum(PRIORITIES).default("normal"),
    refs: RefsSchema.optional(),
    reply_to: z.number().int().positive().optional(),
    /** The sender's current turn was started by a person, so this isn't an automatic answer. */
    prompted: z.boolean().default(false),
  }),
} as const;

export type CommandType = keyof typeof CommandSchemas;
export type Payload<K extends CommandType> = z.output<(typeof CommandSchemas)[K]>;
