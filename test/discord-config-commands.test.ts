// `/autocraft config ...`: a Discord member holding the Community Managers' role changes AutoCraft's Discord settings from Discord, each
// change audited under the Discord user; anyone else is refused with one line and nothing changes. The operators' path still works.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Interactions, type Interaction } from "../src/discord/interactions.ts";
import { DiscordKeys } from "../src/discord/keys.ts";
import { installConfigCommands } from "../src/discord/config-commands.ts";
import { COMMUNITY_MANAGER_ROLE, RoleConfigError, roleConfig, setRoleConfig } from "../src/discord/role-panel.ts";
import type { CommandDef, DiscordRest, EditBody, MessageBody } from "../src/discord/rest.ts";
import { loadRunnerRoles, setRunnerRoles } from "../src/data/discord/index.ts";
import { addRestrictedRunner } from "../src/data/access/tokens.ts";
import { rowid } from "../src/db/kx.ts";
import { putChannel } from "../src/dash/api/discord.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "discord-config-commands-"));
const db = await connectDb(join(dir, "d.db"));
const keys = new DiscordKeys("c".repeat(40));
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

class FakeRest implements DiscordRest {
  edits: EditBody[] = [];
  async createMessage(_c: string, _b: MessageBody) { return { id: "r" }; }
  async startThread() { return { id: "t" }; }
  async editMessage() {}
  async deleteMessage() {}
  async interactionCallback() {}
  async editInteractionResponse(_a: string, _t: string, body: EditBody) { this.edits.push(body); }
  async overwriteGuildCommands(_a: string, _g: string, _c: CommandDef[]) {}
}

const rest = new FakeRest();
const ix = new Interactions(rest, (l) => assert.fail(l));
const READ = async (owner: string, name: string) => ({ owner, name: name.toLowerCase(), private: false, hasIssues: true, archived: false });
const MINT = async (): Promise<string> => { throw new Error("no app in tests"); };
installConfigCommands(ix, { db, keys, filing: { read: READ, mint: MINT } });

const MANAGER = "300000000000000010", MEMBER = "300000000000000011";
const GUILD = "900000000000000301", DEV = "900000000000000302", GENERAL = "900000000000000303";
let ids = 0;

/**
 * Runs `/autocraft config <sub>` as `user` in `channel`, holding `roles`; the reply's text. `member: null` sends no member at all;
 * `thread` makes the channel a thread (`channel` its id) with that type and, when the payload names it, its parent.
 */
const config = async (sub: string, user: string, o: { channel?: string; roles?: readonly string[]; member?: Interaction["member"] | null; thread?: { type: number; parent_id?: string | null }; options?: { name: string; type: number; value: unknown }[] } = {}): Promise<string> => {
  const seen = rest.edits.length;
  const i: Interaction = {
    id: `i${++ids}`, token: "t", type: 2, application_id: "app1", guild_id: GUILD, channel_id: o.channel ?? DEV,
    ...(o.thread && { channel: { id: o.channel ?? DEV, ...o.thread } }),
    ...(o.member !== null && { member: o.member ?? { user: { id: user }, roles: [...(o.roles ?? [])] } }),
    data: { name: "autocraft", type: 1, options: [{ name: "config", type: 2, options: [{ name: sub, type: 1, options: o.options ?? [] }] }] },
  };
  ix.dispatch("INTERACTION_CREATE", i);
  for (let k = 0; k < 1000 && rest.edits.length === seen; k++) await new Promise((r) => setTimeout(r, 5));
  // The reply must be this call's: an earlier test's reply is still the last edit, so a call that answers nothing must fail here.
  assert.ok(rest.edits.length > seen, `no reply to /autocraft config ${sub}`);
  return rest.edits.at(-1)!.content ?? "";
};
const opt = (name: string, value: unknown, type = 3) => ({ name, type, value });
const asManager = { roles: [COMMUNITY_MANAGER_ROLE] };

/** The audit rows of the Discord settings (`discord-*`), oldest first: the actor, the action and the target. */
const discordAudit = async () => (await db.all(db.k.selectFrom("audit").select(["login", "action", "target", "details"]).where("action", "like", "discord-%").orderBy(rowid("audit")))) as { login: string; action: string; target: string | null; details: string | null }[];

before(async () => {
  await db.run(db.k.insertInto("discord_channels").values([
    { channel_id: DEV, guild_id: GUILD, guild_name: "G", name: "dev-testing", watched: 0, review: 0, parent_id: null },
    { channel_id: GENERAL, guild_id: GUILD, guild_name: "G", name: "general", watched: 0, review: 0, parent_id: null },
  ]));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "lumen" }).onConflict((oc) => oc.doNothing()));
  await db.run(db.k.insertInto("main.repos").values({ name: "lumen", owner: "example-studio", default_branch: "main", visibility: "public" }).onConflict((oc) => oc.column("name").doUpdateSet({ visibility: "public" })));
});

test("a member without the Community Managers' role is refused on every subcommand and nothing changes", async () => {
  const before = await discordAudit();
  const cases: [string, { name: string; type: number; value: unknown }[]][] = [
    ["channel", [opt("flag", "watch"), opt("state", "on")]],
    ["channel-repo", [opt("repo", "lumen")]],
    ["runner-role", [opt("role", "900000000000000001", 8), opt("state", "on")]],
    ["react", [opt("state", "off")]],
    ["contact", [opt("text", "hello")]],
    ["role-panel", [opt("state", "on"), opt("role", "900000000000000001", 8)]],
    ["filing", [opt("action", "add"), opt("repo", "example-studio/new")]],
    ["offer", [opt("repo", "lumen"), opt("state", "off")]],
  ];
  for (const [sub, options] of cases) {
    const said = await config(sub, MEMBER, { roles: ["900000000000000002"], options });
    assert.match(said, /^Only Community Managers can change AutoCraft's Discord settings from Discord\. Nothing changed\./, sub);
  }
  const watched = await db.get(db.k.selectFrom("discord_channels").select("watched").where("channel_id", "=", DEV));
  assert.equal(watched?.watched, 0);
  assert.deepEqual(await discordAudit(), before, "a refusal writes no audit row");
});

test("a Community Manager switches each channel flag of the channel they run it in, each audited under the Discord user", async () => {
  for (const flag of ["watch", "review", "command", "alerts"]) {
    const said = await config("channel", MANAGER, { ...asManager, options: [opt("flag", flag), opt("state", "on")] });
    assert.match(said, /is on for this channel/, `${flag}: ${said}`);
  }
  const row = await db.get(db.k.selectFrom("discord_channels").select(["watched", "review", "command", "alerts"]).where("channel_id", "=", DEV));
  assert.equal(row?.watched, 1);
  assert.equal(row?.review, 1);
  assert.equal(row?.command, 1);
  assert.equal(row?.alerts, 1);
  // The control panel is read by everyone who can see its channel: the reply to turning it on says so.
  assert.match(await config("channel", MANAGER, { ...asManager, options: [opt("flag", "command"), opt("state", "on")] }), /staff-only channel/);

  const said = await config("channel", MANAGER, { ...asManager, options: [opt("flag", "watch"), opt("state", "off")] });
  assert.match(said, /is off for this channel/);
  assert.equal((await db.get(db.k.selectFrom("discord_channels").select("watched").where("channel_id", "=", DEV)))?.watched, 0);

  const rows = (await discordAudit()).filter((r) => r.target === DEV);
  const actions = rows.map((r) => r.action);
  assert.ok(actions.includes("discord-watch") && actions.includes("discord-unwatch") && actions.includes("discord-review-channel") && actions.includes("discord-command-channel") && actions.includes("discord-alert-channel"), actions.join(","));
  for (const r of rows) {
    assert.match(r.login, /^discord:/, "the actor is the Discord user, never the user's id");
    assert.doesNotMatch(r.login, new RegExp(MANAGER), "the audit holds no Discord id");
    assert.match(r.details ?? "", /"via":"discord"/);
  }
});

test("a channel the bot has not reported cannot be changed, and a runner switch change is audited", async () => {
  const said = await config("channel", MANAGER, { ...asManager, channel: "900000000000000399", options: [opt("flag", "watch"), opt("state", "on")] });
  assert.match(said, /has not reported this channel/);

  await config("channel", MANAGER, { ...asManager, options: [opt("flag", "runner"), opt("state", "on")] });
  assert.equal((await db.get(db.k.selectFrom("discord_channels").select("runner").where("channel_id", "=", DEV)))?.runner, 1);
  await config("channel", MANAGER, { ...asManager, options: [opt("flag", "runner"), opt("state", "off")] });
  assert.equal((await db.get(db.k.selectFrom("discord_channels").select("runner").where("channel_id", "=", DEV)))?.runner, 0);
  assert.ok((await discordAudit()).some((r) => r.action === "discord-unrunner-channel" && r.target === DEV));
});

test("a Community Manager sets the roles that allow a Task Runner in the server, each change audited with the roles before and after", async () => {
  const ROLE = "900000000000000100";
  await config("runner-role", MANAGER, { ...asManager, options: [opt("role", ROLE, 8), opt("state", "on")] });
  assert.deepEqual((await loadRunnerRoles(db, GUILD)).map((r) => r.roleId), [ROLE]);
  const again = await config("runner-role", MANAGER, { ...asManager, options: [opt("role", ROLE, 8), opt("state", "on")] });
  assert.match(again, /already on/);
  await config("runner-role", MANAGER, { ...asManager, options: [opt("role", ROLE, 8), opt("state", "off")] });
  assert.deepEqual(await loadRunnerRoles(db, GUILD), []);

  const audits = (await discordAudit()).filter((r) => r.action === "discord-runner-roles");
  assert.equal(audits.length, 2);
  assert.match(audits[0]!.details ?? "", new RegExp(`"after":\\["${ROLE}"\\]`));
  assert.match(audits[1]!.details ?? "", /"after":\[\]/);
});

test("reactions, the contact text, the contributor role panel and a channel's default repo are set from Discord and audited", async () => {
  assert.match(await config("react", MANAGER, { ...asManager, options: [opt("state", "off")] }), /Reactions are off/);
  assert.match(await config("react", MANAGER, { ...asManager, options: [opt("emoji", "not an emoji!!")] }), /must be a custom emoji name/);
  assert.match(await config("react", MANAGER, { ...asManager, options: [opt("emoji", "bot")] }), /reaction emoji is bot/);

  assert.match(await config("contact", MANAGER, { ...asManager, options: [opt("text", "community@example.test")] }), /saved/);

  assert.match(await config("role-panel", MANAGER, { ...asManager, options: [opt("state", "on")] }), /Give the role/, "the panel needs its role");
  const saved = await config("role-panel", MANAGER, { ...asManager, options: [opt("state", "on"), opt("role", "900000000000000200", 8)] });
  assert.match(saved, /saved for this channel/);
  assert.doesNotMatch(saved, /is posted/, "the reply does not claim the panel is posted: the bot posts it in the background");
  assert.match(await config("role-panel", MANAGER, { ...asManager, options: [opt("state", "off")] }), /is off/);

  assert.match(await config("channel-repo", MANAGER, { ...asManager, options: [opt("repo", "lumen")] }), /default repo is .*lumen/);
  assert.equal((await db.get(db.k.selectFrom("discord_channels").select("default_repo").where("channel_id", "=", DEV)))?.default_repo, "lumen");
  assert.match(await config("channel-repo", MANAGER, { ...asManager, options: [opt("repo", "nobody-studio/unknown")] }), /not a public tracked repo/);
  assert.match(await config("channel-repo", MANAGER, { ...asManager, options: [] }), /no default repo now/);

  const actions = (await discordAudit()).map((r) => r.action);
  for (const a of ["discord-react-off", "discord-react-emoji", "discord-contact", "discord-role-panel", "discord-default-repo"]) assert.ok(actions.includes(a), a);
});

test("a Community Manager files into and offers repos from Discord, and the bot's repo select follows", async () => {
  assert.match(await config("filing", MANAGER, { ...asManager, options: [opt("action", "add"), opt("repo", "example-studio/sketchpad")] }), /sketchpad/);
  assert.match(await config("filing", MANAGER, { ...asManager, options: [opt("action", "remove"), opt("repo", "example-studio/sketchpad")] }), /no longer a filing-only repo/);
  assert.match(await config("filing", MANAGER, { ...asManager, options: [opt("action", "remove"), opt("repo", "example-studio/sketchpad")] }), /not a filing-only repo/);

  assert.match(await config("offer", MANAGER, { ...asManager, options: [opt("repo", "lumen"), opt("state", "off")] }), /no longer offers .*lumen/);
  assert.match(await config("offer", MANAGER, { ...asManager, options: [opt("repo", "nobody/unknown"), opt("state", "on")] }), /not a public tracked repo/);
  const actions = (await discordAudit()).map((r) => r.action);
  assert.ok(actions.includes("discord-filing-add") && actions.includes("discord-filing-remove"), actions.join(","));
  assert.ok(actions.some((a) => a.startsWith("discord-offer-")), actions.join(","));
});

test("the operators' path still changes a channel and audits the operator, not the Discord user", async () => {
  await putChannel(db, { user: { login: "op", role: "operator" }, json: { channelId: GENERAL, watched: true } } as never);
  const row = await db.get(db.k.selectFrom("audit").select(["login", "action", "target"]).where("action", "=", "discord-watch").where("target", "=", GENERAL));
  assert.equal(row?.login, "op");
});

test("a payload with no member, or a member with no roles, is refused and nothing changes", async () => {
  const before = await discordAudit();
  // No member at all: no Discord user is known. A member with no roles: not a Community Manager.
  const none = await config("channel", MEMBER, { member: null, options: [opt("flag", "watch"), opt("state", "on")] });
  assert.match(none, /^This command needs a Discord user\.$/);
  const noRoles = await config("channel", MEMBER, { member: { user: { id: MEMBER } }, options: [opt("flag", "watch"), opt("state", "on")] });
  assert.match(noRoles, /^Only Community Managers can change AutoCraft's Discord settings from Discord\. Nothing changed\./);
  assert.deepEqual(await discordAudit(), before, "a refusal writes no audit row");
  assert.equal((await db.get(db.k.selectFrom("discord_channels").select("watched").where("channel_id", "=", DEV)))?.watched, 0);
});

test("runner-role refuses the server's @everyone role and a 51st role, and writes nothing", async () => {
  const before = await discordAudit();
  assert.match(await config("runner-role", MANAGER, { ...asManager, options: [opt("role", GUILD, 8), opt("state", "on")] }), /@everyone/);

  const full = Array.from({ length: 50 }, (_, k) => `900000000000001${String(k).padStart(3, "0")}`);
  await setRunnerRoles(db, GUILD, full);
  assert.match(await config("runner-role", MANAGER, { ...asManager, options: [opt("role", "900000000000001999", 8), opt("state", "on")] }), /at most 50 roles/);
  assert.deepEqual((await loadRunnerRoles(db, GUILD)).map((r) => r.roleId).sort(), [...full].sort(), "the fifty stay as they were");
  assert.deepEqual(await discordAudit(), before, "refusals write no audit row");
  await setRunnerRoles(db, GUILD, []);
});

test("a server whose list is already over the cap can still remove a role; adding one stays refused", async () => {
  // 52 stored: a removal leaves 51, still over the cap, which the removal must allow.
  const over = Array.from({ length: 52 }, (_, k) => `900000000000002${String(k).padStart(3, "0")}`);
  await setRunnerRoles(db, GUILD, over);
  assert.match(await config("runner-role", MANAGER, { ...asManager, options: [opt("role", over[0]!, 8), opt("state", "off")] }), /may no longer connect/);
  assert.deepEqual((await loadRunnerRoles(db, GUILD)).map((r) => r.roleId).sort(), over.slice(1).sort(), "the removal went through: fifty-one remain");
  assert.match(await config("runner-role", MANAGER, { ...asManager, options: [opt("role", "900000000000002999", 8), opt("state", "on")] }), /at most 50 roles/);
  await setRunnerRoles(db, GUILD, []);
});

test("turning off a runner channel or a runner role ends the restricted Task Runners that no longer qualify", async () => {
  const ROLE = "900000000000000100";
  const holder = keys.hash("author", MEMBER);
  const held = { guild: GUILD, roles: [ROLE], userSealed: "sealed" };
  const restrictedRows = async () => await db.all(db.k.selectFrom("main.mcp_tokens").select("id").where("restricted", "=", 1));

  await config("channel", MANAGER, { ...asManager, options: [opt("flag", "runner"), opt("state", "on")] });
  await config("runner-role", MANAGER, { ...asManager, options: [opt("role", ROLE, 8), opt("state", "on")] });
  assert.equal(typeof await addRestrictedRunner(db, "olli", holder, held, "hash-role", null, Date.now()), "object");
  assert.equal((await restrictedRows()).length, 1);

  assert.match(await config("runner-role", MANAGER, { ...asManager, options: [opt("role", ROLE, 8), opt("state", "off")] }), /may no longer connect/);
  assert.equal((await restrictedRows()).length, 0, "the runner whose member lost its only allowed role ends");
  assert.ok((await discordAudit()).some((r) => r.action === "discord-runner-roles" && /"runners":1/.test(r.details ?? "")), "the change says how many ended");

  await config("runner-role", MANAGER, { ...asManager, options: [opt("role", ROLE, 8), opt("state", "on")] });
  assert.equal(typeof await addRestrictedRunner(db, "olli", holder, held, "hash-channel", null, Date.now()), "object");
  assert.equal((await restrictedRows()).length, 1);
  await config("channel", MANAGER, { ...asManager, options: [opt("flag", "runner"), opt("state", "off")] });
  assert.equal((await restrictedRows()).length, 0, "turning off the last runner channel ends it");
  assert.ok((await discordAudit()).some((r) => r.action === "discord-unrunner-channel" && /"runners":1/.test(r.details ?? "")));
  await config("runner-role", MANAGER, { ...asManager, options: [opt("role", ROLE, 8), opt("state", "off")] });
});

test("the contributor role panel refuses a role that admits a Task Runner, and writes nothing", async () => {
  const RUNNER = "900000000000000400";
  await setRunnerRoles(db, GUILD, [RUNNER]);
  try {
    const said = await config("role-panel", MANAGER, { ...asManager, options: [opt("state", "on"), opt("role", RUNNER, 8)] });
    assert.match(said, /connect a Task Runner, and Verify would give it/);
    await assert.rejects(setRoleConfig(db, "op", { channelId: DEV, roleId: RUNNER }), RoleConfigError);
    assert.equal(await roleConfig(db), null, "no panel is set");
  } finally {
    await setRunnerRoles(db, GUILD, []);
  }
});

test("the contributor role panel refuses the Community Managers' role on both paths, and writes nothing", async () => {
  const said = await config("role-panel", MANAGER, { ...asManager, options: [opt("state", "on"), opt("role", COMMUNITY_MANAGER_ROLE, 8)] });
  assert.match(said, /Community Managers' role: Verify would give it to anyone/);
  await assert.rejects(setRoleConfig(db, "op", { channelId: DEV, roleId: COMMUNITY_MANAGER_ROLE }), RoleConfigError);
  assert.equal(await roleConfig(db), null, "no panel is set");
  assert.ok(!(await discordAudit()).some((r) => r.action === "discord-role-panel" && (r.details ?? "").includes(COMMUNITY_MANAGER_ROLE)));
});

test("a thread's switches count under its parent when the payload names it; a thread it does not name, and a panel in a thread, are refused", async () => {
  const THREAD = "900000000000000310", ROLE = "900000000000000200";
  assert.match(await config("channel", MANAGER, { ...asManager, channel: THREAD, thread: { type: 11, parent_id: DEV }, options: [opt("flag", "watch"), opt("state", "on")] }), /is on for this channel/);
  assert.equal((await db.get(db.k.selectFrom("discord_channels").select("watched").where("channel_id", "=", DEV)))?.watched, 1, "the parent is the channel switched");
  await config("channel", MANAGER, { ...asManager, channel: THREAD, thread: { type: 11, parent_id: DEV }, options: [opt("flag", "watch"), opt("state", "off")] });

  const before = await discordAudit();
  assert.match(await config("channel", MANAGER, { ...asManager, channel: THREAD, thread: { type: 11 }, options: [opt("flag", "watch"), opt("state", "on")] }), /not in a thread/);
  assert.match(await config("channel-repo", MANAGER, { ...asManager, channel: THREAD, thread: { type: 12 }, options: [opt("repo", "lumen")] }), /not in a thread/);
  assert.match(await config("role-panel", MANAGER, { ...asManager, channel: THREAD, thread: { type: 11, parent_id: DEV }, options: [opt("state", "on"), opt("role", ROLE, 8)] }), /not in a thread/);
  assert.deepEqual(await discordAudit(), before, "refusals write no audit row");
});
