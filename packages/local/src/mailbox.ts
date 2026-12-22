// SPDX-License-Identifier: Apache-2.0
// What an agent has yet to hear and to read. The messages themselves are in the
// room's state; this keeps only their numbers, on disk per agent, so that each
// message is shown once, after a restart too.
import { LIMITS, type Message } from "@crewlatch/core";
import type { RoomCache } from "./cache.js";
import type { MailMarks, RepoData } from "./data.js";
import { digest, pushed } from "./peer.js";
import { concerns } from "./relevance.js";

/** Urgent messages in one go. The rest follow after the next tool calls. */
const PUSH = 3;
const MAX_UNREAD = 200;

export class Mailbox {
  private owner: string | null = null;
  /** Everything up to `floor` has been dealt with, and `done` besides. */
  private marks: MailMarks = { floor: 0, done: [], unread: [] };

  constructor(
    private readonly cache: RoomCache,
    private readonly me: () => string | null,
    private readonly store: () => RepoData | null,
  ) {}

  /** Finds the current agent's place, once the relay has told us the room's state. */
  open(): void {
    const id = this.me();
    const s = this.cache.state;
    if (id === null || s === null || id === this.owner) return;
    this.owner = id;
    const saved = this.store()?.readMail(id) ?? null;
    // What was said before an agent came isn't meant for it.
    if (saved === null || saved.floor > s.seq) {
      this.marks = { floor: s.seq, done: [], unread: [] };
      this.save();
    } else this.marks = saved;
  }

  save(): void {
    if (this.owner === null) return;
    // The room keeps its last 1,000 messages, so older numbers mean nothing any more.
    this.marks.done = this.marks.done.slice(-LIMITS.messages);
    this.store()?.writeMail(this.owner, this.marks);
  }

  /** What concerns this agent and hasn't been mentioned to it, oldest first. */
  private pending(): Message[] {
    const s = this.cache.state;
    const id = this.me();
    if (s === null || !this.cache.live || id === null || id !== this.owner) return [];
    const now = this.cache.now();
    const { floor, done } = this.marks;
    return s.messages.filter(
      (m) => m.seq > floor && !done.includes(m.seq) && concerns(s, m, id, now),
    );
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
    this.marks.done.push(...take.map((m) => m.seq));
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
    this.marks.floor = s.seq;
    this.marks.done = [];
    if (all.length === 0) return null;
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
    this.marks.done.push(...seqs.filter((q) => q > this.marks.floor));
    this.marks.done = [...new Set(this.marks.done)];
    this.marks.unread = this.marks.unread.filter((q) => !got.has(q));
    this.save();
  }
}
