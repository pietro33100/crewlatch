// SPDX-License-Identifier: Apache-2.0
// The room engine (ADR 0010): one room's relay logic, host-neutral. The
// Durable Object (src/room.ts) and Phase 7's Node relay drive it; tests drive
// it on node:sqlite with a manual clock.
//
// Every inbound event (a frame, a close, the alarm, a join or a create) runs
// the same way:
// 1. read the clock once, before any await; that one value is the event's time;
// 2. do the async work (SHA-256 of tokens, codes and commands);
// 3. one synchronous section: read state, apply, commit, enqueue frames;
// 4. re-arm the alarm, then wait for durable() and send what was enqueued.
// Core clamps the time to the room's last event (effectiveNow), so a host
// whose clock is behind can never revive what has expired.
import {
  type Actor,
  type ApplyResult,
  apply,
  CLOSE,
  type ClientFrame,
  type Command,
  CoreError,
  CreateRoomSchema,
  checkRetry,
  type ErrorCode,
  effectiveNow,
  emptyIdem,
  encodeFrame,
  execute,
  FRAME_LIMITS,
  fitsFrame,
  type HelloFrame,
  idemCanon,
  idemKey,
  JoinRequestSchema,
  type Member,
  MINUTE_MS,
  nextDeadline,
  type Outcome,
  PING,
  PONG,
  PROTOCOL_VERSION,
  parseClientFrame,
  RelayCommandSchemas,
  type RelayCommandType,
  type RoomEvent,
  RoomSettingsSchema,
  type RoomState,
  resolveCaller,
  SNAPSHOT_PART_UNITS,
  settingsHash,
  validCommandId,
} from "@crewlatch/core";
import { sameDigest } from "./auth.js";
import type { Conn, ConnMeta, Host, HttpReply } from "./host.js";
import { httpError } from "./http.js";
import { newId, newInviteCode, newToken, normalizeInvite } from "./ids.js";
import { LIMITS_RELAY, RateLimiter } from "./limits.js";
import { Outbox } from "./outbox.js";
import { type IdemWrite, type InviteRow, type PushToken, Storage } from "./storage.js";

export interface EngineOptions {
  /** Events between snapshots. */
  snapshotEvery?: number;
  /** The retained log: at most this many events below the snapshot… */
  retainEvents?: number;
  /** …and none older than this. */
  retainMs?: number;
  /** UTF-16 units per stored snapshot part (a row is capped at 8 MB (R5)). */
  snapshotPartUnits?: number;
  /** A resume further behind than this gets a snapshot instead of events. */
  maxWelcomeEvents?: number;
  /**
   * Mark agents offline that are online in state but have no socket, at the
   * first event after boot. Off only where agents connect without sockets
   * (the differential test).
   */
  reconcileOnBoot?: boolean;
}

export interface CommandResult {
  outcome: Outcome;
  events: RoomEvent[];
  replayed: boolean;
}

export type Admission = { ok: true } | { ok: false; status: number; message: string };

const DAY_MS = 24 * 60 * MINUTE_MS;
/** A push token this many events old has to be asked for again. */
const MAX_SINCE_TOKEN = 1_000;
const SYSTEM: Actor = { kind: "system" };
/** System commands skip idempotency, so their id only has to be valid. */
const RELAY_ID = "relay";

const HTTP_STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  paused: 409,
  idempotency_conflict: 409,
  too_large: 413,
  rate_limited: 429,
  internal: 500,
};

const INVITE_REFUSED = httpError(403, "forbidden", "invalid or expired invite");

const own = <T>(rec: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(rec, key) ? rec[key] : undefined;

const isRelayCommand = (type: string): type is RelayCommandType =>
  Object.hasOwn(RelayCommandSchemas, type);

const tokenIn = (payload: unknown): string | null => {
  const t = (payload as { token?: unknown } | null | undefined)?.token;
  return typeof t === "string" ? t : null;
};

const errFrame = (code: ErrorCode, message: string, id?: string): string =>
  encodeFrame(
    id === undefined
      ? { v: PROTOCOL_VERSION, kind: "err", code, message }
      : { v: PROTOCOL_VERSION, kind: "err", id, code, message },
  );

const openedAt = (c: Conn): number => {
  const m = c.meta();
  return m.phase === "closed" ? 0 : m.opened_at;
};

const usable = (i: InviteRow, at: number): boolean =>
  !i.revoked && i.uses_left > 0 && i.expires_at > at;

type Authed = Extract<ConnMeta, { phase: "authed" }>;
type Opened = Extract<ConnMeta, { phase: "open" }>;

export class RoomEngine {
  private s: RoomState;
  private readonly storage: Storage;
  private readonly out = new Outbox();
  private readonly opts: Required<EngineOptions>;
  private armedAt: number | null = null;
  private reconciled: boolean;
  private behind = false;
  private broken = false;
  private stepBacks = 0;
  /** setAlarm calls: each is billed as a row written. */
  private alarmsSet = 0;
  /** The last frame from each socket (in memory; pings and attachments cover hibernation). */
  private readonly heard = new Map<string, number>();
  private readonly buckets = new Map<string, RateLimiter>();
  /** Hellos waiting for their token's hash, per socket, and sockets that closed meanwhile. */
  private readonly hellos = new Map<string, number>();
  private readonly closedMidHello = new Set<string>();

  constructor(
    private readonly host: Host,
    opts: EngineOptions = {},
  ) {
    this.opts = {
      // ADR 0004: a wake reads every event since the snapshot (rows read are billed).
      snapshotEvery: opts.snapshotEvery ?? 100,
      retainEvents: opts.retainEvents ?? 10_000,
      retainMs: opts.retainMs ?? 7 * DAY_MS,
      snapshotPartUnits: opts.snapshotPartUnits ?? SNAPSHOT_PART_UNITS,
      maxWelcomeEvents: opts.maxWelcomeEvents ?? 1_000,
      reconcileOnBoot: opts.reconcileOnBoot ?? true,
    };
    this.storage = new Storage(host.store, this.opts);
    this.s = this.storage.boot();
    this.reconciled = !this.opts.reconcileOnBoot;
  }

  get state(): RoomState {
    return this.s;
  }

  /** True after a failed durable(): the host must discard this engine and start a new one. */
  get failed(): boolean {
    return this.broken;
  }

  /** What alarm the runtime has armed, as read at boot. */
  armed(at: number | null): void {
    this.armedAt = at;
  }

  exists(): boolean {
    return this.s.room_id !== null;
  }

  stats(): {
    rows_written: number;
    rows_read: number;
    alarms_set: number;
    clock_step_back: number;
    seq: number;
    sockets: number;
  } {
    return {
      rows_written: this.host.store.rowsWritten(),
      rows_read: this.host.store.rowsRead(),
      alarms_set: this.alarmsSet,
      clock_step_back: this.stepBacks,
      seq: this.s.seq,
      sockets: this.host.conns().length,
    };
  }

  /**
   * Whether a new socket may be accepted; checked before the upgrade. Sockets
   * that haven't said hello don't count against a newcomer: onOpen closes the
   * oldest of them instead, so silent sockets can't lock a room.
   */
  admit(): Admission {
    if (!this.exists()) return { ok: false, status: 404, message: "no such room" };
    const authed = this.host.conns().filter((c) => c.meta().phase === "authed").length;
    if (authed + LIMITS_RELAY.unauthedSockets >= LIMITS_RELAY.sockets) {
      return { ok: false, status: 429, message: "too many connections" };
    }
    return { ok: true };
  }

  // ------------------------------------------------------------ inbound events

  async create(body: unknown): Promise<HttpReply> {
    return this.handle(async (now) => {
      const p = CreateRoomSchema.safeParse(body);
      if (!p.success) return httpError(400, "bad_request", "invalid create request");
      const settings = p.data.settings ?? {};
      if (!RoomSettingsSchema.safeParse(settings).success) {
        return httpError(400, "bad_request", "invalid room settings");
      }
      const exists = httpError(409, "conflict", "the room already exists");
      if (this.exists()) return exists;
      const rnd = (n: number) => this.host.random(n);
      const memberId = newId(rnd, "m");
      const token = newToken(rnd);
      const code = newInviteCode(rnd);
      const [tokenHash, codeHash] = await Promise.all([
        this.host.sha256(token),
        this.host.sha256(code),
      ]);
      // The section.
      if (this.exists()) return exists;
      const r = this.run(
        SYSTEM,
        "room_create",
        {
          room_id: p.data.room_id,
          settings,
          admin: { member_id: memberId, name: p.data.admin_name },
        },
        now,
      );
      if (!r.outcome.ok) return this.httpOf(r.outcome);
      const at = this.at(now);
      const invite = {
        id: newId(rnd, "i"),
        expires_at: at + 1440 * MINUTE_MS,
        uses: 10,
      };
      this.persist(r, null, now, () => {
        this.storage.insertToken(tokenHash, memberId, at);
        this.storage.insertInvite({
          id: invite.id,
          hash: codeHash,
          role: "member",
          expires_at: invite.expires_at,
          uses_left: invite.uses,
          revoked: false,
          created_at: at,
          created_by: memberId,
        });
      });
      return {
        status: 201,
        body: {
          room_id: p.data.room_id,
          member_id: memberId,
          role: "admin",
          token,
          invite: { ...invite, code },
        },
      };
    });
  }

  async join(body: unknown): Promise<HttpReply> {
    return this.handle(async (now) => {
      const p = JoinRequestSchema.safeParse(body);
      if (!p.success) return httpError(400, "bad_request", "invalid join request");
      if (!this.exists()) return httpError(404, "not_found", "no such room");
      const rnd = (n: number) => this.host.random(n);
      const memberId = newId(rnd, "m");
      const token = newToken(rnd);
      const [codeHash, tokenHash] = await Promise.all([
        this.host.sha256(normalizeInvite(p.data.invite)),
        this.host.sha256(token),
      ]);
      // The section.
      const at = this.at(now);
      const inv = this.storage.inviteByHash(codeHash);
      if (inv === undefined || !usable(inv, at)) return INVITE_REFUSED;
      // A revoked member's invites die with it (they are also marked at revocation).
      const by = inv.created_by === undefined ? undefined : own(this.s.members, inv.created_by);
      if (by === undefined || by.revoked) return INVITE_REFUSED;
      const r = this.run(
        SYSTEM,
        "member_join",
        { member_id: memberId, name: p.data.name, role: inv.role },
        now,
      );
      if (!r.outcome.ok) return this.httpOf(r.outcome);
      this.persist(r, null, now, () => {
        this.storage.useInvite(inv.id);
        this.storage.insertToken(tokenHash, memberId, at);
      });
      return {
        status: 200,
        body: { room_id: this.s.room_id, member_id: memberId, role: inv.role, token },
      };
    });
  }

  async onOpen(conn: Conn): Promise<void> {
    await this.handle((now) => {
      conn.setMeta({ phase: "open", opened_at: now, failures: 0 });
      const waiting = this.host
        .conns()
        .filter((c) => c.id !== conn.id && c.meta().phase === "open")
        .sort((a, b) => openedAt(a) - openedAt(b) || (a.id < b.id ? -1 : 1));
      // The oldest silent sockets make way: a client says hello at once.
      const excess = Math.max(0, waiting.length - (LIMITS_RELAY.unauthedSockets - 1));
      for (const c of waiting.slice(0, excess)) {
        this.drop(c, CLOSE.timeout, "timeout", now);
      }
    });
  }

  async onFrame(conn: Conn, data: string | ArrayBuffer): Promise<void> {
    await this.handle((now) => this.frame(conn, data, now));
  }

  /** The socket closed (the peer, the network or the runtime). */
  async onClose(conn: Conn, _code: number): Promise<void> {
    await this.handle((now) => {
      const m = conn.meta();
      if (this.hellos.has(conn.id)) this.closedMidHello.add(conn.id);
      this.forget(conn);
      if (m.phase === "authed" && m.agent_id !== null && !this.hasSocket(m.agent_id, conn)) {
        // If that has to be tried again, this socket mustn't pass for the agent's.
        if (!this.takeOffline(m.agent_id, now)) conn.setMeta({ phase: "closed" });
      }
    });
  }

  /** The room's alarm: liveness, then deadlines (tick), then the next alarm. */
  async onAlarm(): Promise<void> {
    const now = this.host.now();
    this.armedAt = null;
    if (this.broken) throw new Error("the room's storage failed; it must restart");
    try {
      this.begin(now);
      this.sweep(now);
      this.system("tick", {}, now);
      this.rearm(now);
    } catch {
      // The runtime would retry a throwing alarm a few times and then give up;
      // this one keeps trying, once a minute, and says so.
      this.host.log("alarm failed; retrying in 60 s");
      this.arm(now + LIMITS_RELAY.alarmRetryMs);
    }
    await this.settle();
  }

  /**
   * The command path every client command takes, for hosts and tests. With
   * `idem` the (member, id) store applies, as for client commands; the relay's
   * own system commands skip it.
   */
  async executeCommand(
    actor: Actor,
    cmd: Command,
    opts: { idem: boolean },
  ): Promise<CommandResult> {
    return this.handle((now) => this.command(actor, cmd, now, opts.idem, null));
  }

  // ------------------------------------------------------------------ frames

  private async frame(conn: Conn, data: string | ArrayBuffer, now: number): Promise<void> {
    const m = conn.meta();
    if (m.phase === "closed") return;
    if (typeof data !== "string") {
      this.out.send(conn, errFrame("bad_request", "binary frames aren't supported"));
      this.drop(conn, CLOSE.unsupported, "binary", now);
      return;
    }
    // A15: 16 KiB until a hello succeeds, 1 MiB after.
    if (!fitsFrame(data, m.phase === "authed" ? FRAME_LIMITS.authed : FRAME_LIMITS.preHello)) {
      this.out.send(conn, errFrame("too_large", "frame too large"));
      if (m.phase === "open") this.drop(conn, CLOSE.tooLarge, "too large", now);
      return;
    }
    if (data === PING) {
      // Hosts without auto-response (Node) see pings here: they count as life.
      if (m.phase === "authed") this.heard.set(conn.id, now);
      this.out.send(conn, PONG);
      return;
    }
    const p = parseClientFrame(data);
    if (!p.ok) {
      if (p.close !== undefined) {
        this.out.send(conn, errFrame(p.code, p.message));
        this.drop(conn, p.close, "protocol", now);
      } else if (m.phase === "open") {
        this.failHello(conn, m, p.code, p.message);
      } else {
        this.out.send(conn, errFrame(p.code, p.message));
      }
      return;
    }
    const f = p.frame;
    try {
      await this.client(conn, m, f, now);
    } catch (e) {
      // A failed commit was rolled back and its state never adopted, so the
      // room is unchanged; the client hears so instead of waiting forever.
      if (this.broken || e instanceof CoreError) throw e;
      this.host.log("a frame failed; replied internal");
      const id = f.kind === "cmd" ? f.id : undefined;
      this.out.send(conn, errFrame("internal", "the relay couldn't handle this frame", id));
    }
  }

  private async client(conn: Conn, m: ConnMeta, f: ClientFrame, now: number): Promise<void> {
    if (m.phase === "closed") return;
    if (m.phase === "open") {
      if (f.kind !== "hello") this.failHello(conn, m, "bad_request", "send hello first");
      else await this.hello(conn, f, now);
      return;
    }
    this.heard.set(conn.id, now);
    if (f.kind === "hello") {
      this.out.send(conn, errFrame("bad_request", "already said hello"));
      return;
    }
    const bucket = this.buckets.get(conn.id) ?? new RateLimiter(now);
    this.buckets.set(conn.id, bucket);
    if (!bucket.take(now)) {
      this.out.send(conn, errFrame("rate_limited", "too many commands; slow down", f.id));
      return;
    }
    if (m.agent_id !== null && f.as !== undefined) {
      this.out.send(conn, errFrame("bad_request", "this connection acts for its own agent", f.id));
      return;
    }
    const agentId = m.agent_id ?? f.as;
    const actor: Actor = {
      kind: "member",
      member_id: m.member_id,
      ...(agentId === undefined ? {} : { agent_id: agentId }),
    };
    await this.command(actor, { id: f.id, type: f.type, payload: f.payload }, now, true, conn);
  }

  private failHello(conn: Conn, m: Opened, code: ErrorCode, message: string): void {
    this.out.send(conn, errFrame(code, message));
    const failures = m.failures + 1;
    if (failures >= LIMITS_RELAY.helloFailures) {
      conn.setMeta({ phase: "closed" });
      this.forget(conn);
      this.out.close(conn, CLOSE.unauthorized, "unauthorized");
    } else {
      conn.setMeta({ ...m, failures });
    }
  }

  private async hello(conn: Conn, f: HelloFrame, now: number): Promise<void> {
    this.hellos.set(conn.id, (this.hellos.get(conn.id) ?? 0) + 1);
    let tokenHash: string;
    try {
      tokenHash = await this.host.sha256(f.token);
    } finally {
      const left = (this.hellos.get(conn.id) ?? 1) - 1;
      if (left === 0) this.hellos.delete(conn.id);
      else this.hellos.set(conn.id, left);
    }
    // The section. A socket that closed while its token was hashed gets no agent.
    if (this.closedMidHello.has(conn.id)) {
      if (!this.hellos.has(conn.id)) this.closedMidHello.delete(conn.id);
      return;
    }
    const m = conn.meta();
    if (m.phase !== "open") {
      // Another hello on this socket finished first.
      if (m.phase === "authed") this.out.send(conn, errFrame("bad_request", "already said hello"));
      return;
    }
    const memberId = this.storage.memberOfToken(tokenHash);
    const member = memberId === null ? undefined : own(this.s.members, memberId);
    if (member === undefined || member.revoked) {
      this.failHello(conn, m, "unauthorized", "unknown or revoked token");
      return;
    }
    const full = this.noPlaceFor(member, f);
    if (full !== null) {
      this.out.send(conn, errFrame("rate_limited", full));
      this.drop(conn, CLOSE.full, "full", now);
      return;
    }
    let agent: { id: string; name: string } | null = null;
    if (f.agent !== undefined) {
      const wanted = f.agent_id === undefined ? undefined : own(this.s.agents, f.agent_id);
      // ADR 0006: an id is reused only if it is this member's agent.
      const agentId =
        wanted !== undefined && wanted.member_id === member.id
          ? wanted.id
          : newId((n) => this.host.random(n), "a");
      const r = this.run(
        SYSTEM,
        "agent_connect",
        {
          agent_id: agentId,
          member_id: member.id,
          machine_label: f.agent.machine_label,
          ...(f.agent.cc_version === undefined ? {} : { cc_version: f.agent.cc_version }),
          ...(f.agent.branch === undefined ? {} : { branch: f.agent.branch }),
        },
        now,
      );
      if (!r.outcome.ok) {
        this.out.send(conn, errFrame(r.outcome.error.code, r.outcome.error.message));
        this.drop(conn, CLOSE.full, "full", now);
        return;
      }
      // Before this socket counts as authed: its welcome carries these events.
      // And before the older socket goes: if the commit fails, nothing changed.
      this.persist(r, null, now);
      // The agent's older socket is replaced: closed, without an offline blip.
      for (const c of this.authedConns()) {
        if (c.id !== conn.id && (c.meta() as Authed).agent_id === agentId) {
          c.setMeta({ phase: "closed" });
          this.forget(c);
          this.out.close(c, CLOSE.replaced, "replaced");
        }
      }
      const res = r.outcome.result as { agent_id: string; name: string };
      agent = { id: res.agent_id, name: res.name };
    }
    conn.setMeta({
      phase: "authed",
      opened_at: m.opened_at,
      authed_at: now,
      member_id: member.id,
      agent_id: agent?.id ?? null,
    });
    this.heard.set(conn.id, now);
    this.buckets.set(conn.id, new RateLimiter(now));
    this.out.send(conn, this.welcome(member, agent, f.last_seq));
  }

  /** Why this member can't have one more connection, or null if they can. */
  private noPlaceFor(member: Member, f: HelloFrame): string | null {
    const { sockets, unauthedSockets, adminSockets, socketsPerMember } = LIMITS_RELAY;
    // An agent that reconnects takes its old socket's place, so that one doesn't count.
    const back = f.agent === undefined ? undefined : f.agent_id;
    const open = this.authedConns()
      .map((c) => c.meta() as Authed)
      .filter((o) => back === undefined || o.agent_id !== back || o.member_id !== member.id);
    if (open.filter((o) => o.member_id === member.id).length >= socketsPerMember) {
      return "this member has too many connections";
    }
    if (member.role === "admin") return null; // admit() has looked at the total
    const members = open.filter((o) => own(this.s.members, o.member_id)?.role !== "admin").length;
    return members >= sockets - unauthedSockets - adminSockets ? "the room is full" : null;
  }

  private welcome(
    member: Member,
    agent: { id: string; name: string } | null,
    last?: number,
  ): string {
    const hi = this.s.seq;
    const base = {
      v: PROTOCOL_VERSION,
      kind: "welcome",
      agent,
      member: { id: member.id, role: member.role },
      room: { id: this.s.room_id, settings_hash: settingsHash(this.s.settings) },
      seq: hi,
    };
    if (last !== undefined && last <= hi && hi - last <= this.opts.maxWelcomeEvents) {
      const floor = this.storage.logFloor() ?? hi + 1;
      if (last >= floor - 1) {
        const events = this.storage.eventsAfter(last, hi - last);
        return encodeFrame({ ...base, mode: "events", events });
      }
    }
    return encodeFrame({ ...base, mode: "snapshot", snapshot: this.s });
  }

  // ---------------------------------------------------------------- commands

  private async command(
    actor: Actor,
    cmd: Command,
    now: number,
    useIdem: boolean,
    reply: Conn | null,
  ): Promise<CommandResult> {
    const relay = isRelayCommand(cmd.type) ? cmd.type : null;
    // invite_list reads only, so it skips the store (and replays nothing stale).
    const keyed = useIdem && validCommandId(cmd.id) && relay !== "invite_list";
    const key = keyed ? idemKey(actor, cmd.id) : null;
    const hash = keyed ? await this.host.sha256(idemCanon(cmd)) : "";
    // A secret to hand out, or one that is handed in. Only its hash is stored.
    let secret: string | null = null;
    if (relay === "invite_create") secret = newInviteCode((n) => this.host.random(n));
    if (relay === "slot_token") secret = newToken((n) => this.host.random(n));
    if (relay === "push_check") secret = tokenIn(cmd.payload);
    const secretHash = secret === null ? "" : await this.host.sha256(secret);
    // The section: no awaits from here to the commit.
    let res: CommandResult;
    if (useIdem && !validCommandId(cmd.id)) {
      // core's own refusal, with nothing stored.
      res = {
        outcome: execute(this.s, emptyIdem(), cmd, { actor, now }).outcome,
        events: [],
        replayed: false,
      };
    } else {
      const at = this.at(now);
      const retry =
        key === null
          ? { kind: "new" as const }
          : checkRetry(this.storage.idem(key)?.entry, hash, at);
      if (retry.kind !== "new") {
        res = { outcome: retry.outcome, events: [], replayed: retry.kind === "replay" };
      } else if (relay === null) {
        const r = apply(this.s, cmd, { actor, now });
        this.persist(r, key === null ? null : { key, hash, outcome: r.outcome, at }, now);
        res = { outcome: r.outcome, events: r.events, replayed: false };
      } else {
        res = this.relayCommand(
          relay,
          actor,
          cmd,
          at,
          key === null ? null : { key, hash },
          secret,
          secretHash,
        );
      }
    }
    if (reply !== null) {
      const o = res.outcome;
      this.out.send(
        reply,
        o.ok
          ? encodeFrame({ v: PROTOCOL_VERSION, kind: "ack", id: cmd.id, result: o.result })
          : errFrame(o.error.code, o.error.message, cmd.id),
      );
    }
    return res;
  }

  /** Invites and the push token: relay state, not room state, so no events. */
  private relayCommand(
    type: RelayCommandType,
    actor: Actor,
    cmd: Command,
    at: number,
    idem: { key: string; hash: string } | null,
    secret: string | null,
    secretHash: string,
  ): CommandResult {
    let outcome: Outcome;
    let stored: Outcome;
    let write: (() => void) | undefined;
    try {
      const audience = type === "slot_token" ? "agent" : type === "push_check" ? "member" : "admin";
      const caller = resolveCaller(this.s, actor, audience);
      const parsed = RelayCommandSchemas[type].safeParse(cmd.payload);
      if (!parsed.success) throw new CoreError("bad_request", `invalid ${type} payload`);
      const member = caller.member as Member; // of every actor but the relay itself
      if (type === "slot_token") {
        const p = parsed.data as { task_id: string; sha: string };
        const t = own(this.s.tasks, p.task_id);
        if (t === undefined) throw new CoreError("not_found", "no such task");
        if (t.claimant !== caller.agent?.id) {
          throw new CoreError("forbidden", `task ${t.id} isn't yours`);
        }
        const { holder, expires_at } = this.s.slot;
        if (holder !== t.id || expires_at === null || expires_at <= at) {
          throw new CoreError("conflict", `task ${t.id} doesn't hold a live merge slot`);
        }
        const push: PushToken = {
          hash: secretHash,
          task_id: t.id,
          sha: p.sha,
          member_id: member.id,
          seq: this.s.seq,
        };
        write = () => this.storage.setPushToken(push);
        const result = { task_id: t.id, sha: p.sha };
        outcome = { ok: true, result: { ...result, token: secret } };
        stored = { ok: true, result: { ...result, token: null } };
      } else if (type === "push_check") {
        const p = parsed.data as { branch: string; sha: string };
        if (!this.mayPush(secretHash, p, member, at)) {
          throw new CoreError("forbidden", "that token doesn't allow this push");
        }
        write = () => this.storage.dropPushToken();
        outcome = stored = { ok: true, result: { branch: p.branch, sha: p.sha } };
      } else if (type === "invite_create") {
        const p = parsed.data as { ttl_min: number; uses: number; role: "admin" | "member" };
        if (this.storage.usableInvites(at) >= LIMITS_RELAY.invites) {
          throw new CoreError("too_large", "the room has too many invites");
        }
        const id = newId((n) => this.host.random(n), "i");
        const expires_at = at + p.ttl_min * MINUTE_MS;
        write = () =>
          this.storage.insertInvite({
            id,
            hash: secretHash,
            role: p.role,
            expires_at,
            uses_left: p.uses,
            revoked: false,
            created_at: at,
            created_by: member.id,
          });
        const result = { invite_id: id, role: p.role, expires_at, uses: p.uses };
        outcome = { ok: true, result: { ...result, code: secret } };
        // A replay gets everything but the code: it is shown once.
        stored = { ok: true, result: { ...result, code: null } };
      } else if (type === "invite_revoke") {
        const p = parsed.data as { invite_id: string };
        if (this.storage.inviteById(p.invite_id) === undefined) {
          throw new CoreError("not_found", "no such invite");
        }
        write = () => this.storage.revokeInvite(p.invite_id);
        outcome = stored = { ok: true, result: { invite_id: p.invite_id } };
      } else {
        const invites = this.storage
          .invites()
          .filter((i) => usable(i, at))
          .map((i) => ({
            invite_id: i.id,
            role: i.role,
            expires_at: i.expires_at,
            uses_left: i.uses_left,
            created_at: i.created_at,
          }));
        outcome = stored = { ok: true, result: { invites } };
      }
    } catch (e) {
      if (!(e instanceof CoreError)) throw e;
      outcome = stored = { ok: false, error: { code: e.code, message: e.message } };
    }
    const row: IdemWrite | null = idem === null ? null : { ...idem, outcome: stored, at };
    if (row !== null || write !== undefined) this.storage.commit([], row, this.s, at, write);
    return { outcome, events: [], replayed: false };
  }

  /** Whether this is the unused token for that push, and the slot it came with was never let go. */
  private mayPush(
    hash: string,
    push: { branch: string; sha: string },
    member: Member,
    at: number,
  ): boolean {
    const t = this.storage.pushToken();
    if (t === null || !sameDigest(t.hash, hash)) return false;
    if (t.member_id !== member.id || t.sha !== push.sha) return false;
    if (push.branch !== this.s.settings.integration_branch) return false;
    const { holder, expires_at } = this.s.slot;
    if (holder !== t.task_id || expires_at === null || expires_at <= at) return false;
    // The same task may have lost the slot and got it again. If the log doesn't reach back, say no.
    const since = this.storage.eventsAfter(t.seq, MAX_SINCE_TOKEN);
    return since.length === this.s.seq - t.seq && since.every((e) => e.type !== "slot_released");
  }

  // ------------------------------------------------------------ the section

  /** Reads the clock once, runs the event, re-arms, then sends once durable. */
  private async handle<T>(fn: (now: number) => T | Promise<T>): Promise<T> {
    const now = this.host.now();
    if (this.broken) throw new Error("the room's storage failed; it must restart");
    let out: T;
    try {
      this.begin(now);
      out = await fn(now);
      this.rearm(now);
    } finally {
      await this.settle();
    }
    return out;
  }

  /** At the start of every event: notice a clock behind the room's, and reconcile once after boot. */
  private begin(now: number): void {
    if (now < this.s.clock - LIMITS_RELAY.stepBackMs) {
      this.stepBacks += 1;
      if (!this.behind) this.host.log("clock stepped back; acting at the last event's time");
      this.behind = true;
    } else {
      this.behind = false;
    }
    if (!this.reconciled) {
      this.reconciled = true;
      // A deploy or crash drops sockets without delivering their close: an
      // agent left online with no socket would never be abandoned.
      for (const id of Object.keys(this.s.agents).sort()) {
        const a = own(this.s.agents, id);
        if (a !== undefined && a.status !== "offline" && !this.hasSocket(id)) {
          if (!this.takeOffline(id, now)) break;
        }
      }
    }
  }

  /**
   * An agent's last socket is gone. If that can't be stored (a full disk), the
   * next event reconciles again, and the alarm sees to it that there is one:
   * nothing else would ever notice, and its work would stay claimed for good.
   */
  private takeOffline(agentId: string, now: number): boolean {
    try {
      this.system("agent_disconnect", { agent_id: agentId }, now);
      return true;
    } catch {
      this.reconciled = false;
      this.host.log("an agent left, and that couldn't be stored; trying again");
      return false;
    }
  }

  /**
   * Waits until every write so far is durable, then sends what this event
   * queued (and anything earlier). Always awaited, even with nothing queued:
   * an HTTP reply (a join's token) also reports a commit.
   */
  private async settle(): Promise<void> {
    const g = this.out.seal();
    try {
      await this.host.durable();
    } catch (e) {
      // What is queued may describe writes that never became durable.
      this.out.discard();
      this.broken = true;
      throw e;
    }
    this.out.flushThrough(g);
  }

  private at(now: number): number {
    return effectiveNow(this.s, now);
  }

  private run(actor: Actor, type: string, payload: unknown, now: number): ApplyResult {
    return apply(this.s, { id: RELAY_ID, type, payload }, { actor, now });
  }

  /** A relay-originated system command; a refusal (e.g. already offline) changes nothing. */
  private system(type: string, payload: unknown, now: number): void {
    const r = this.run(SYSTEM, type, payload, now);
    if (r.outcome.ok) this.persist(r, null, now);
  }

  /** Commits, adopts the new state, and fans the events out to every authed socket. */
  private persist(r: ApplyResult, idem: IdemWrite | null, now: number, extra?: () => void): void {
    if (r.events.length === 0 && idem === null && extra === undefined) return;
    const revoked = r.events.flatMap((e) =>
      e.type === "member_revoked" ? [e.payload.member_id] : [],
    );
    const writes =
      revoked.length === 0
        ? extra
        : () => {
            extra?.();
            // In the same commit: a revoked member's invites must not outlive it.
            for (const id of revoked) this.storage.revokeInvitesBy(id);
          };
    this.storage.commit(r.events, idem, r.state, this.at(now), writes);
    this.s = r.state;
    if (r.events.length === 0) return;
    const conns = this.authedConns();
    for (const e of r.events) {
      const text = encodeFrame({ v: PROTOCOL_VERSION, kind: "evt", ...e });
      for (const c of conns) this.out.send(c, text);
    }
    for (const e of r.events) {
      if (e.type === "member_revoked") this.closeMember(e.payload.member_id);
    }
  }

  private closeMember(memberId: string): void {
    for (const c of this.authedConns()) {
      if ((c.meta() as Authed).member_id === memberId) {
        c.setMeta({ phase: "closed" });
        this.forget(c);
        this.out.close(c, CLOSE.revoked, "revoked");
      }
    }
  }

  private httpOf(o: Outcome): HttpReply {
    if (o.ok) return { status: 200, body: { result: o.result } };
    return httpError(HTTP_STATUS[o.error.code], o.error.code, o.error.message);
  }

  // --------------------------------------------------------------- liveness

  private authedConns(): Conn[] {
    return this.host.conns().filter((c) => c.meta().phase === "authed");
  }

  private hasSocket(agentId: string, except?: Conn): boolean {
    return this.host.conns().some((c) => {
      if (except !== undefined && c.id === except.id) return false;
      const m = c.meta();
      return m.phase === "authed" && m.agent_id === agentId;
    });
  }

  private forget(conn: Conn): void {
    this.heard.delete(conn.id);
    this.buckets.delete(conn.id);
  }

  /** The relay closes a socket: later frames and its close are ignored; its agent goes offline. */
  private drop(conn: Conn, code: number, reason: string, now: number): void {
    const m = conn.meta();
    conn.setMeta({ phase: "closed" });
    this.forget(conn);
    this.out.close(conn, code, reason);
    if (m.phase === "authed" && m.agent_id !== null && !this.hasSocket(m.agent_id)) {
      this.takeOffline(m.agent_id, now);
    }
  }

  private sweep(now: number): void {
    for (const c of this.host.conns()) {
      const m = c.meta();
      if (m.phase === "open" && now - m.opened_at > LIMITS_RELAY.helloMs) {
        this.drop(c, CLOSE.timeout, "timeout", now);
      } else if (m.phase === "authed") {
        const heard = Math.max(this.heard.get(c.id) ?? 0, this.host.pingAt(c) ?? 0, m.authed_at);
        if (now - heard > LIMITS_RELAY.staleMs) this.drop(c, CLOSE.timeout, "timeout", now);
      }
    }
  }

  // ------------------------------------------------------------------ alarms

  /**
   * The alarm goes to the earliest of the room's next deadline and, while any
   * socket is open, the next liveness sweep. It is set only when that is
   * earlier than what is armed (each setAlarm is a billed write).
   */
  private rearm(now: number): void {
    let target = nextDeadline(this.s);
    if (target !== null && target <= now) target = now + LIMITS_RELAY.alarmFloorMs;
    const conns = this.host.conns();
    if (conns.length > 0) {
      target = Math.min(target ?? Number.POSITIVE_INFINITY, now + LIMITS_RELAY.sweepMs);
    }
    for (const c of conns) {
      // A socket that hasn't said hello is closed just after its 10 s.
      const m = c.meta();
      if (m.phase === "open") {
        target = Math.min(
          target ?? Number.POSITIVE_INFINITY,
          m.opened_at + LIMITS_RELAY.helloMs + 1,
        );
      }
    }
    if (!this.reconciled) {
      target = Math.min(target ?? Number.POSITIVE_INFINITY, now + LIMITS_RELAY.alarmRetryMs);
    }
    if (target === null) return;
    if (this.armedAt !== null && this.armedAt > now && this.armedAt <= target) return;
    this.arm(target);
  }

  private arm(at: number): void {
    this.armedAt = at;
    this.alarmsSet += 1;
    this.host.setAlarm(at);
  }
}
