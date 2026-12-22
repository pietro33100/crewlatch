// SPDX-License-Identifier: Apache-2.0
// What an agent has yet to hear and to read. The messages themselves are in the
// room's state; this keeps only their numbers, on disk per agent, so that each
// message is shown once, after a restart too.
//
// Whether a message concerns the agent is decided once, as it arrives. By the
// time Claude can hear it, the lease or the task it is about may be gone.
import { addressed, type Message, type RoomState } from "@crewlatch/core";
import type { RoomCache } from "./cache.js";
import type { MailMarks, RepoData } from "./data.js";
import { digest, pushed } from "./peer.js";
import { concerns } from "./relevance.js";

/** Urgent messages in one go. The rest follow after the next tool calls. */
const PUSH = 3;
const MAX_UNREAD = 200;

export class Mailbox {
  /** While Claude is sending its person's words, which it needn't hear again. */
  speaking = false;
  private owner: string | null = null;
  /** Every message up to `floor` has been sorted; `waiting` ones haven't been mentioned yet. */
  private marks: MailMarks = { floor: 0, waiting: [], unread: [] };

  constructor(
    private readonly cache: RoomCache,
    private readonly me: () => string | null,
    /** Null too if these marks are no longer ours to keep. */
    private readonly store: () => RepoData | null,
  ) {}

  /** Sorts what has come since. Call it whenever the relay has told us something. */
  sort(): void {
    const id = this.me();
    const s = this.cache.state;
    if (id === null || s === null || !this.cache.live) return;
    if (id !== this.owner) {
      this.owner = id;
      this.marks = this.store()?.readMail(id) ?? this.fresh(s, id);
    }
    // A room whose history was lost counts from the start again.
    if (this.marks.floor > s.seq) this.marks = this.fresh(s, id);
    if (this.marks.floor === s.seq) return;
    const now = this.cache.now();
    for (const m of s.messages) {
      if (m.seq <= this.marks.floor || !concerns(s, m, id, now)) continue;
      const own =
        m.from?.agent_id === null && m.from.member_id === s.agents[id]?.member_id && this.speaking;
      if (!own) this.marks.waiting.push(m.seq);
    }
    this.marks.floor = s.seq;
  }

  /**
   * Where a new agent starts. What was said before it came isn't meant for it,
   * except what its person hasn't heard: messages to them, or to a session of
   * theirs that ended first.
   */
  private fresh(s: RoomState, id: string): MailMarks {
    const mine = s.agents[id]?.member_id;
    const others = Object.values(s.agents).filter((a) => a.id !== id && a.member_id === mine);
    const known = others.map((a) => ({ a, marks: this.store()?.readMail(a.id) ?? null }));
    const heard = (m: Message): boolean =>
      known.some(({ a, marks }) => {
        if (a.status !== "offline" || m.from?.agent_id === a.id) return true;
        if (marks !== null) return m.seq <= marks.floor && !marks.waiting.includes(m.seq);
        return (a.offline_at ?? 0) > m.at; // it ran on another machine
      });
    const waiting = s.messages
      .filter((m) => m.from !== null && m.from.agent_id !== id)
      .filter((m) => m.to === `member:${mine}` || others.some((a) => addressed(s, m, a.id)))
      .filter((m) => !heard(m))
      .map((m) => m.seq);
    return { floor: s.seq, waiting, unread: [] };
  }

  save(): void {
    if (this.owner !== null) this.store()?.writeMail(this.owner, this.marks);
  }

  /** What concerns this agent and hasn't been mentioned to it, oldest first. */
  private pending(): Message[] {
    const s = this.cache.state;
    if (s === null || !this.cache.live || this.owner === null || this.me() !== this.owner) {
      return [];
    }
    const { waiting } = this.marks;
    return waiting.length === 0 ? [] : s.messages.filter((m) => waiting.includes(m.seq));
  }

  get hasUrgent(): boolean {
    return this.pending().some((m) => m.priority === "urgent");
  }

  /** Urgent messages for the middle of a turn, one line each. They count as heard. */
  takeUrgent(): string[] {
    const s = this.cache.state;
    const take = this.pending()
      .filter((m) => m.priority === "urgent")
      .slice(0, PUSH);
    if (s === null || take.length === 0) return [];
    const lines = take.map((m) => {
      const { text, whole } = pushed(s, m);
      if (!whole) this.marks.unread.push(m.seq);
      return text;
    });
    const took = take.map((m) => m.seq);
    this.marks.waiting = this.marks.waiting.filter((q) => !took.includes(q));
    this.save();
    return lines;
  }

  /**
   * The digest for a new prompt: urgent messages, then the newest. Everything
   * so far counts as heard; what wasn't shown in full stays unread.
   */
  takeDigest(max: number): string | null {
    const s = this.cache.state;
    if (s === null || this.me() !== this.owner || !this.cache.live) return null;
    const all = this.pending();
    const urgent = (m: Message): number => (m.priority === "urgent" ? 1 : 0);
    const show = all
      .filter((m) => m.priority !== "low")
      .sort((a, b) => urgent(b) - urgent(a) || b.seq - a.seq);
    const { text, whole } = digest(s, show, max);
    if (show.length > 0 && text === null) return null; // no room now; the next prompt has some
    if (all.length === 0) return null;
    this.marks.waiting = [];
    const left = all.map((m) => m.seq).filter((seq) => !whole.includes(seq));
    this.marks.unread = [...this.marks.unread, ...left].slice(-MAX_UNREAD);
    this.save();
    return text;
  }

  /** Messages for this agent that it hasn't read in full, oldest first. */
  unread(): Message[] {
    const s = this.cache.state;
    if (s === null || this.me() !== this.owner) return [];
    const { unread } = this.marks;
    const seqs = new Set([...unread, ...this.pending().map((m) => m.seq)]);
    return s.messages.filter((m) => seqs.has(m.seq));
  }

  /** Claude has these in full now. */
  read(seqs: readonly number[]): void {
    const got = new Set(seqs);
    this.marks.waiting = this.marks.waiting.filter((q) => !got.has(q));
    this.marks.unread = this.marks.unread.filter((q) => !got.has(q));
    this.save();
  }
}
