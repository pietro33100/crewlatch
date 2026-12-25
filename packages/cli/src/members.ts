// SPDX-License-Identifier: Apache-2.0
// Who is in the room, and taking someone out of it: a machine was lost, a token
// got out, or someone left the team. The relay ends their token, connections and
// invites in one step (ADR 0010).
import type { Member as RoomMember, RoomState } from "@crewlatch/core";
import { z } from "zod";
import { clean, safeName } from "../../local/src/render.js";
import { Fail, type Io, Usage } from "./io.js";
import { personOnly, saysYes } from "./person.js";
import type { Member } from "./relay.js";
import { inRoom } from "./rooms.js";

const HOUR_MS = 3_600_000;
const count = (n: number, one: string): string =>
  `${n === 0 ? "no" : n} ${one}${n === 1 ? "" : "s"}`;

const present = (s: RoomState): RoomMember[] =>
  Object.values(s.members)
    .filter((m) => !m.revoked)
    .sort((a, b) => a.joined_at - b.joined_at || (a.id < b.id ? -1 : 1));

const InvitesSchema = z.object({
  invites: z.array(
    z.object({
      invite_id: z.string().regex(/^\w{1,64}$/),
      role: z.enum(["admin", "member"]),
      expires_at: z.number(),
      uses_left: z.number(),
    }),
  ),
});

const left = (ms: number): string => {
  const h = Math.ceil(ms / HOUR_MS);
  return h <= 1 ? "for less than an hour" : `for ${h} more hours`;
};

type Invite = z.output<typeof InvitesSchema>["invites"][number];
/** Only an admin may ask. */
const openInvites = async (m: Member): Promise<Invite[]> => {
  const r = await m.cmd("invite_list", {});
  const open = r.ok ? InvitesSchema.safeParse(r.result).data?.invites : undefined;
  if (open === undefined) throw new Fail("the relay didn't say which invites are open");
  return open;
};
const showInvites = (io: Io, m: Member, open: readonly Invite[]): void => {
  for (const i of open) {
    const as = i.role === "admin" ? "as an ADMIN" : "as a member";
    io.out(
      `  ${i.invite_id}  ${as}, ${count(i.uses_left, "use")} left, ${left(i.expires_at - m.now())}`,
    );
  }
};

export const showMembers = (io: Io): Promise<void> =>
  inRoom(io, async (m, state, { creds }) => {
    const all = present(state);
    const names = all.map((x) => safeName(x.name));
    const wide = Math.max(...names.map((n) => n.length));
    all.forEach((x, i) => {
      const agents = Object.values(state.agents).filter(
        (a) => a.member_id === x.id && a.status !== "offline",
      );
      const you = x.id === creds.member_id ? ", you" : "";
      const name = (names[i] ?? "").padEnd(wide);
      io.out(
        `${name}  ${x.role.padEnd(6)}  ${x.id}  ${count(agents.length, "agent")} online${you}`,
      );
    });
    if (state.members[creds.member_id]?.role !== "admin") return;
    const open = await openInvites(m);
    if (open.length === 0) return;
    io.out("");
    io.out("Open invites:");
    showInvites(io, m, open);
    io.out("To end one: crewlatch invite --cancel <its id>");
  });

export const removeMember = async (io: Io, who: string | undefined): Promise<void> => {
  personOnly(io, "members remove");
  if (who === undefined) throw new Usage("say whom: crewlatch members remove <name or id>");
  await inRoom(io, async (m, state, { creds }) => {
    const all = present(state);
    const byId = all.filter((x) => x.id === who);
    const found = byId.length > 0 ? byId : all.filter((x) => x.name === who);
    const [one] = found;
    if (one === undefined) throw new Fail("nobody in the room has that name or id");
    const name = safeName(one.name);
    if (found.length > 1) {
      const ids = found.map((x) => x.id).join(", ");
      throw new Fail(`more than one person is called ${name}. Use the id: ${ids}`);
    }
    if (one.id === creds.member_id) throw new Fail("that's you. Another admin can remove you");
    if (io.interactive) {
      io.out("Their token and the invites they made stop working at once. What their agents");
      io.out(`were doing is free again after ${state.settings.abandon_grace_min} minutes.`);
      if (!(await saysYes(io, `Remove ${name} from the room?`))) throw new Fail("nobody removed");
    }
    const r = await m.cmd("member_revoke", { member_id: one.id });
    if (!r.ok) throw new Fail(`the relay refused: ${clean(r.message, 200)}`);
    io.out(`Removed ${name}.`);
    await endInvites(io, m, name);
  });
};

/** Invites are for several people, so the one that somebody came with may still be open. */
const endInvites = async (io: Io, m: Member, name: string): Promise<void> => {
  const open = await openInvites(m);
  if (open.length > 0) {
    io.out(`Whoever knows an open invite can join with it, ${name} too:`);
    showInvites(io, m, open);
    const which = open.length === 1 ? "that invite" : `all ${open.length} of them`;
    if (!io.interactive || !(await saysYes(io, `End ${which} as well?`))) {
      io.out("To end one: crewlatch invite --cancel <its id>");
      return;
    }
    for (const i of open) {
      const r = await m.cmd("invite_revoke", { invite_id: i.invite_id });
      if (!r.ok) throw new Fail(`the relay refused: ${clean(r.message, 200)}`);
    }
  }
  io.out(`${name} can only come back with a new invite.`);
};

export const cancelInvite = async (io: Io, id: string): Promise<void> => {
  if (!/^\w{1,64}$/.test(id)) throw new Usage("give the invite's id, from: crewlatch members");
  const r = await inRoom(io, (m) => m.cmd("invite_revoke", { invite_id: id }));
  if (!r.ok) throw new Fail(`the relay refused: ${clean(r.message, 200)}`);
  io.out("That invite is cancelled. Whoever has joined with it stays in the room.");
};
