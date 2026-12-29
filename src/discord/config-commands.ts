// `/autocraft config ...`: AutoCraft's Discord settings, set from Discord by the Community Managers instead of the operators' pages.
// Each subcommand acts on the server and channel it is run in, and is open only to a member who holds COMMUNITY_MANAGER_ROLE: the
// interaction carries the member's roles, so no Discord lookup is made. Anyone else gets one line, and nothing changes.
//
// Every change is audited under the actor `discord:<keyed hash of the user id>` (the hash the bot keeps for the user, never the id),
// with the same audit kinds the operators' path writes. details.via "discord" is set on the rows these handlers write with their own
// details; the role panel, filing and offer rows are written by shared helpers that add no via, and their actor tells them apart.
// The operators' pages and MCP tools stay as they are (src/dash/api/discord.ts). Replies are visible to the caller only.
import type { Db } from "../db/index.ts";
import { audit } from "./audit.ts";
import type { Call, Interactions } from "./interactions.ts";
import type { DiscordKeys } from "./keys.ts";
import { t } from "../i18n/index.ts";
import { writeSetting } from "../data/control/index.ts";
import { isPublicRepo } from "../public/status.ts";
import { keyOrWritten, shownRepo } from "../owners.ts";
import { loadRunnerRoles, markAlerts, markCommand, markReview, markRunner, markWatched, setDefaultRepo, setRunnerRoles } from "../data/discord/index.ts";
import { removeUnqualified } from "../remote/restricted.ts";
import { setReactEmoji, validReactEmoji } from "./react.ts";
import { COMMUNITY_MANAGER_ROLE, setRoleConfig, RoleConfigError } from "./role-panel.ts";
import { plain } from "./reply.ts";
import { addFilingRepo, FilingRepoError, removeFilingRepo, setOffered, type ReadRepo } from "./filing-repos.ts";

/** Discord's thread channel types: announcement, public and private threads. */
const THREAD_TYPES = [10, 11, 12];
/** Roles a server may allow to connect a Task Runner: the cap putRunnerRoles (src/dash/api/discord.ts) enforces too. */
const RUNNER_ROLES_MAX = 50;

/** `filing` is the GitHub reads a filing-only repo takes (src/discord/filing-repos.ts), the production ones when absent. */
export type ConfigDeps = { db: Db; keys: DiscordKeys; filing?: { read?: ReadRepo; mint?: (owner: string, repo: string) => Promise<string> } };

/** The channel switches a subcommand names, and the audit kinds of each state. */
const FLAGS = ["watch", "review", "runner", "command", "alerts"] as const;
type Flag = (typeof FLAGS)[number];

const VIA = { via: "discord" };

const flagLabel = (f: Flag): string => {
  switch (f) {
    case "watch": return t("Watch");
    case "review": return t("Review channel");
    case "runner": return t("Task Runner");
    case "command": return t("Control panel");
    case "alerts": return t("Status board");
  }
};

const stateWord = (on: boolean): string => (on ? t("on") : t("off"));

/** The actor the audit rows of a Discord user carry. */
export const configActor = (keys: DiscordKeys, userId: string): string => `discord:${keys.hash("author", userId)}`;

/**
 * `channelId` is the channel the switches act on: a thread's parent, which the bot's channel rows hold a thread under, when the payload
 * names it. `thread` is set for any thread, so a thread the payload does not place is refused with the line to run it in the channel.
 */
type Gate = { ok: true; actor: string; channelId: string | null; guildId: string | null; thread: boolean } | { ok: false; line: string };

/** Whether the caller may change the settings: a Discord user holding the Community Managers' role. */
function gate(keys: DiscordKeys, call: Call): Gate {
  if (!call.userId) return { ok: false, line: t("This command needs a Discord user.") };
  if (!(call.interaction.member?.roles ?? []).includes(COMMUNITY_MANAGER_ROLE)) {
    return { ok: false, line: t("Only Community Managers can change AutoCraft's Discord settings from Discord. Nothing changed.") };
  }
  const ch = call.interaction.channel, thread = ch?.type !== undefined && THREAD_TYPES.includes(ch.type);
  const channelId = thread ? (ch?.parent_id ?? null) : (call.interaction.channel_id ?? null);
  return { ok: true, actor: configActor(keys, call.userId), channelId, guildId: call.interaction.guild_id ?? null, thread };
}

const NOT_REPORTED = (): string => t("The bot has not reported this channel, so its settings cannot change yet.");
const IN_THREAD = (): string => t("Run it in the channel itself, not in a thread: this thread's channel is not known to the bot.");
const CONTROL_PANEL_WARNING = (): string => t("The control panel shows tracked repos that need attention, maintainer logins and decision counts to everyone who can see this channel. Use a staff-only channel.");

/** The channel switches of this channel: the mark, and its audit kind for each state. */
const MARKS: Record<Exclude<Flag, "alerts">, { mark: (db: Db, channelId: string, on: boolean) => Promise<number>; on: string; off: string }> = {
  watch: { mark: markWatched, on: "discord-watch", off: "discord-unwatch" },
  review: { mark: markReview, on: "discord-review-channel", off: "discord-unreview-channel" },
  runner: { mark: markRunner, on: "discord-runner-channel", off: "discord-unrunner-channel" },
  command: { mark: markCommand, on: "discord-command-channel", off: "discord-uncommand-channel" },
};

/** Sets one switch of a channel; the refusal line, or null when it is set and audited. Turning off the last runner channel ends the restricted runners there, as the operators' path does. */
async function setFlag(db: Db, actor: string, channelId: string, flag: Flag, on: boolean): Promise<string | null> {
  return await db.write(async () => {
    if (flag === "alerts") {
      const marked = await markAlerts(db, channelId, on);
      if (marked === "unknown") return NOT_REPORTED();
      if (marked === "forum") return t("A forum channel takes posts, not messages: the status board cannot be kept there.");
      await audit(db, actor, on ? "discord-alert-channel" : "discord-unalert-channel", channelId, VIA);
      return null;
    }
    const spec = MARKS[flag];
    if (!await spec.mark(db, channelId, on)) return NOT_REPORTED();
    const runners = !on && flag === "runner" ? await removeUnqualified(db) : [];
    await audit(db, actor, on ? spec.on : spec.off, channelId, { ...VIA, ...(runners.length ? { runners: runners.length } : {}) });
    return null;
  });
}

export function installConfigCommands(ix: Interactions, deps: ConfigDeps): void {
  const { db, keys } = deps;
  const def = {
    name: "autocraft", type: 1 as const, description: "AutoCraft", dm_permission: false,
    options: [
      { type: 2, name: "config", description: "Community Managers: AutoCraft's Discord settings", options: [
        { type: 1, name: "channel", description: "A switch of this channel", options: [
          { type: 3, name: "flag", description: "Which switch", required: true, choices: FLAGS.map((f) => ({ name: f, value: f })) },
          { type: 3, name: "state", description: "on or off", required: true, choices: [{ name: "on", value: "on" }, { name: "off", value: "off" }] },
        ] },
        { type: 1, name: "channel-repo", description: "The repo this channel's commands default to", options: [
          { type: 3, name: "repo", description: "A public tracked repo; leave out to clear it", max_length: 200 },
        ] },
        { type: 1, name: "runner-role", description: "Whether a role may connect a Task Runner in this server", options: [
          { type: 8, name: "role", description: "The role", required: true },
          { type: 3, name: "state", description: "on or off", required: true, choices: [{ name: "on", value: "on" }, { name: "off", value: "off" }] },
        ] },
        { type: 1, name: "react", description: "Whether AutoCraft reacts to messages it records, and with which emoji", options: [
          { type: 3, name: "state", description: "on or off", choices: [{ name: "on", value: "on" }, { name: "off", value: "off" }] },
          { type: 3, name: "emoji", description: "A custom emoji name or one emoji", max_length: 32 },
        ] },
        { type: 1, name: "contact", description: "The contact text on the privacy and terms pages", options: [
          { type: 3, name: "text", description: "Up to 300 characters; leave out to clear it", max_length: 300 },
        ] },
        { type: 1, name: "role-panel", description: "Post or remove the contributor role panel in this channel", options: [
          { type: 3, name: "state", description: "on or off", required: true, choices: [{ name: "on", value: "on" }, { name: "off", value: "off" }] },
          { type: 8, name: "role", description: "The role the panel gives; needed to turn it on" },
        ] },
        { type: 1, name: "filing", description: "The filing-only repos AutoCraft files into", options: [
          { type: 3, name: "action", description: "add or remove", required: true, choices: [{ name: "add", value: "add" }, { name: "remove", value: "remove" }] },
          { type: 3, name: "repo", description: "owner/name", required: true, max_length: 200 },
        ] },
        { type: 1, name: "offer", description: "Whether the bot offers a public repo in its repo select", options: [
          { type: 3, name: "repo", description: "A public tracked repo", required: true, max_length: 200 },
          { type: 3, name: "state", description: "on or off", required: true, choices: [{ name: "on", value: "on" }, { name: "off", value: "off" }] },
        ] },
      ] },
    ],
  };
  /** A config subcommand: the gate first, then the handler's reply line. */
  const config = (sub: string, handler: (call: Call, g: Extract<Gate, { ok: true }>) => Promise<string>, d: typeof def | null = null): void =>
    ix.command(`autocraft config ${sub}`, d, async (call) => {
      const g = gate(keys, call);
      if (!g.ok) return void (await call.edit({ content: g.line }));
      await call.edit({ content: (await handler(call, g)).slice(0, 1990) });
    });

  config("channel", async (call, g) => {
    if (!g.channelId) return g.thread ? IN_THREAD() : t("Run it in a channel.");
    const flag = call.option("flag") as Flag | undefined, on = call.option("state") === "on";
    if (!flag || !(FLAGS as readonly string[]).includes(flag)) return t("Choose a switch.");
    const refused = await setFlag(db, g.actor, g.channelId, flag, on);
    if (refused) return refused;
    const said = t("{flag} is {state} for this channel.", { flag: flagLabel(flag), state: stateWord(on) });
    return flag === "command" && on ? `${said}\n${CONTROL_PANEL_WARNING()}` : said;
  }, def);

  config("channel-repo", async (call, g) => {
    if (!g.channelId) return g.thread ? IN_THREAD() : t("Run it in a channel.");
    const written = call.option("repo")?.trim();
    const repo = written ? keyOrWritten(written) : null;
    if (repo !== null && !await isPublicRepo(db, repo)) return t("That is not a public tracked repo.");
    return await db.write(async () => {
      if (!await setDefaultRepo(db, g.channelId!, repo)) return NOT_REPORTED();
      await audit(db, g.actor, "discord-default-repo", g.channelId!, { repo, ...VIA });
      return repo === null ? t("This channel has no default repo now.") : t("This channel's default repo is {repo}.", { repo: shownRepo(repo) });
    });
  });

  config("runner-role", async (call, g) => {
    const role = call.option("role"), on = call.option("state") === "on";
    if (!g.guildId || !role) return t("Choose a role.");
    // The server's @everyone role (its id is the guild's) is refused when it is turned on: every member holds it, so it would let any member connect a runner. Turning it off stays possible.
    if (on && role === g.guildId) return t("That is the server's @everyone role. Choose a role that only some members hold.");
    // Read, check and write in one write, so two changes at once cannot drop each other's role or misstate the audit's before.
    return await db.write(async () => {
      const before = (await loadRunnerRoles(db, g.guildId!)).map((r) => r.roleId).sort();
      const after = on ? [...new Set([...before, role])].sort() : before.filter((r) => r !== role);
      if (before.join(",") === after.join(",")) return t("The role was already {state}.", { state: stateWord(on) });
      // The cap stops additions only: a list already over it (set before the cap, or by the operators' path) can still shrink.
      if (on && after.length > RUNNER_ROLES_MAX) return t("A server may allow at most {max} roles to connect a Task Runner.", { max: RUNNER_ROLES_MAX });
      await setRunnerRoles(db, g.guildId!, after);
      // The restricted Task Runners whose member held none of the roles still allowed end.
      const runners = await removeUnqualified(db);
      await audit(db, g.actor, "discord-runner-roles", g.guildId!, { before, after, ...VIA, ...(runners.length ? { runners: runners.length } : {}) });
      return on ? t("The role may now connect a Task Runner in this server.") : t("The role may no longer connect a Task Runner in this server.");
    });
  });

  config("react", async (call, g) => {
    const state = call.option("state"), emoji = call.option("emoji")?.trim();
    if (state === undefined && !emoji) return t("Give state, emoji or both.");
    if (emoji && !validReactEmoji(emoji)) return t("The emoji must be a custom emoji name (2-32 letters, digits or underscores) or one Unicode emoji.");
    // Both changes and their audit rows in one write, so a failure leaves neither applied; the reply is built after it.
    return await db.write(async () => {
      const lines: string[] = [];
      if (state !== undefined) {
        const on = state === "on";
        await writeSetting(db, "discord_react", on ? "on" : "off");
        await audit(db, g.actor, on ? "discord-react-on" : "discord-react-off", null, VIA);
        lines.push(t("Reactions are {state}.", { state: stateWord(on) }));
      }
      if (emoji) {
        await setReactEmoji(db, emoji);
        await audit(db, g.actor, "discord-react-emoji", emoji, VIA);
        lines.push(t("The reaction emoji is {emoji}.", { emoji }));
      }
      return lines.join("\n");
    });
  });

  config("contact", async (call, g) => {
    const text = (call.option("text") ?? "").trim();
    await db.write(async () => {
      await writeSetting(db, "discord_contact", text);
      await audit(db, g.actor, "discord-contact", null, VIA);
    });
    return text ? t("The contact text is saved.") : t("The contact text is cleared.");
  });

  config("role-panel", async (call, g) => {
    if (call.option("state") === "off") {
      await setRoleConfig(db, g.actor, null);
      return t("The contributor role panel is off.");
    }
    const role = call.option("role");
    // A panel is a message in the channel it is run in; a thread has no row of its own for it to be posted under.
    if (g.thread) return IN_THREAD();
    if (!g.channelId || !role) return t("Give the role the panel gives, and run it in the channel to post it in.");
    try {
      await setRoleConfig(db, g.actor, { channelId: g.channelId, roleId: role });
    } catch (e) {
      if (e instanceof RoleConfigError) return e.message;
      throw e;
    }
    // The bot posts the panel in the background (watchRolePanel) and retries a failed post without a reply here, so this line says only what is done.
    return t("The contributor role panel is saved for this channel. The bot posts it there shortly. If posting fails, this reply does not say so: check the channel for the panel.");
  });

  config("filing", async (call, g) => {
    const action = call.option("action"), written = call.option("repo")?.trim() ?? "";
    if (action === "remove") {
      try {
        return await removeFilingRepo(db, g.actor, written)
          ? t("{repo} is no longer a filing-only repo.", { repo: plain(written) })
          : t("That is not a filing-only repo.");
      } catch (e) {
        if (e instanceof FilingRepoError) return e.message;
        throw e;
      }
    }
    try {
      const r = await addFilingRepo(db, g.actor, written, deps.filing ?? {});
      const name = `${r.owner}/${r.name}`;
      return r.mode === "submit"
        ? t("{repo} is a filing-only repo: the bot files into it.", { repo: name })
        : t("{repo} is a link-only repo: items link to it, the bot does not file into it. {why}", { repo: name, why: r.why ?? "" });
    } catch (e) {
      if (e instanceof FilingRepoError) return e.message;
      throw e;
    }
  });

  config("offer", async (call, g) => {
    const written = call.option("repo")?.trim() ?? "";
    const on = call.option("state") === "on";
    const name = keyOrWritten(written);
    if (!await setOffered(db, g.actor, name, on)) return t("That is not a public tracked repo.");
    return on ? t("The bot offers {repo}.", { repo: shownRepo(name) }) : t("The bot no longer offers {repo}.", { repo: shownRepo(name) });
  });
}
