// set_runner_tiers: only a runner's own user sets its tiers; a change the owner may not make is refused with its reason and stores
// nothing; an accepted change reaches the runner on its next claim (ClaimReply.tiers), where the runner applies it over its own
// setting (worker modelsOf); and each change is audited, a change that changes nothing is not.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, type PathLike } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { loadRunnerSnapshot } from "../src/data/runners/runner-snapshot.ts";
import { acceptedModels } from "../src/remote/mode.ts";
import { tiersOf } from "../src/remote/view.ts";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import type { Role } from "../src/dash/types.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { claimCall, claimTiers, type Caller } from "../src/remote/calls.ts";
import * as runnersApi from "../src/dash/api/runners.ts";
import { HttpError } from "../src/dash/server/util.ts";
import { PROTOCOL_VERSION, type Claim, type ServedTiers } from "../src/remote/protocol.ts";
import { setRunnerTiers, tiersOfRunner } from "../src/remote/tiers.ts";
import { reportingTaskRunner } from "./fake-runner.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";
import * as helper from "../worker/autocraft.mjs";

mkdirSync(SCRATCH, { recursive: true });
const db = await connectDb(join(mkdtempSync(join(SCRATCH, "runner-tiers-")), "t.db"));

const env = (login: string, role: Role): McpEnv => ({
  db, baseUrl: null, credential: "connector", canAnswer: true, expensive: () => 0, commandItems: () => 0,
  user: async () => ({ login, role, canWrite: async () => true, canRead: async () => true }) as never,
});
const call = (e: McpEnv, name: string, args: unknown) => handleMcp(e, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as Promise<{ result: { isError?: boolean; content: { text: string }[] } }>;
const storedTiers = async (id: number): Promise<ServedTiers | null> => {
  const row = await db.get(db.k.selectFrom("remote_helpers").select("tiers").where("token_id", "=", id));
  return row?.tiers ? (JSON.parse(row.tiers) as ServedTiers) : null;
};
const auditRows = () => db.all(db.k.selectFrom("audit").select(["login", "details"]).where("action", "=", "runner-tiers"));

/** A claim of the runner `caller` with nothing queued: the reply carries what the server sends the runner back. */
const claimOf = (caller: Caller) => {
  const claim: Claim = {
    requestId: `tiers-claim-${caller.tokenId}-${Math.random().toString(36).slice(2)}`, protocol: PROTOCOL_VERSION, helperVersion: "1.19.0", harness: "claude", harnessVersion: "2.1.323",
    tiers: { top: "opus", mid: "sonnet", small: "haiku" },
  };
  return claimCall(db, caller, claim, async () => true, Date.now());
};

/**
 * The runner's checks (checkReady, runLease) report sandbox-failed before any tier is looked at when /usr/bin/bwrap is not there,
 * and a CI container has no bubblewrap. These fixtures are about tiers and claims, so for their run that one path answers as
 * present, and the rest of the filesystem answers as before. Nothing they run starts bubblewrap: each call stops at its pin
 * check or at the stub server, whether or not the host has one.
 */
const BWRAP_PATH = "/usr/bin/bwrap";
const sandboxed = (name: string, body: () => Promise<void> | void): void => {
  void test(name, async () => {
    // The builtin's object, not the namespace import (read-only): syncBuiltinESMExports then updates the named bindings the runner uses.
    const fsObj = createRequire(import.meta.url)("node:fs") as { existsSync: (p: PathLike) => boolean };
    const real = fsObj.existsSync;
    fsObj.existsSync = (p) => p === BWRAP_PATH || real(p);
    syncBuiltinESMExports();
    try { await body(); } finally { fsObj.existsSync = real; syncBuiltinESMExports(); }
  });
};

test("only a runner's own user sets its tiers: another user, an operator included, finds no such runner", async () => {
  const id = await reportingTaskRunner(db, "alice", 4, "maintainer");
  const bob = await call(env("bob", "operator"), "set_runner_tiers", { runner: String(id), small: null });
  assert.equal(bob.result.isError, true);
  assert.match(bob.result.content[0]!.text, /no Task Runner with the id or name/);
  assert.equal(await storedTiers(id), null);

  const own = await call(env("alice", "maintainer"), "set_runner_tiers", { runner: String(id), small: null });
  assert.equal(own.result.isError, undefined);
  assert.deepEqual(await storedTiers(id), { small: null });
});

test("a change the owner may not make is refused with its reason and stores nothing", async () => {
  const id = await reportingTaskRunner(db, "dana", 4, "maintainer");
  const me = env("dana", "maintainer");
  const refused = async (args: Record<string, unknown>, why: RegExp) => {
    const r = await call(me, "set_runner_tiers", { runner: String(id), ...args });
    assert.equal(r.result.isError, true, JSON.stringify(args));
    assert.match(r.result.content[0]!.text, why);
  };
  // A family the tier does not accept (remote_models: top takes opus and astra): retiering top to sonnet is refused.
  await refused({ top: "sonnet" }, /the top tier accepts opus or astra/);
  // A model of another harness.
  await refused({ small: "gpt-6.3-astra" }, /is no claude model/);
  // Not a model name at all.
  await refused({ mid: "sonnet; rm -rf /" }, /is no claude model/);
  await refused({ mid: 7 }, /"mid" must be a string/);
  // A tier that is not one.
  await refused({ large: "opus" }, /unknown argument "large"/);
  // No tier to set.
  await refused({}, /missing|name at least one tier/);
  assert.equal(await storedTiers(id), null);

  // A runner that has never reported its harness cannot be set: its models are not known yet.
  await createToken(db, "erin", "not yet started", { kind: "runner" });
  const erin = await db.get(db.k.selectFrom("mcp_tokens").select("id").where("login", "=", "erin"));
  const early = await call(env("erin", "maintainer"), "set_runner_tiers", { runner: String(erin!.id), top: "opus" });
  assert.equal(early.result.isError, true);
  assert.match(early.result.content[0]!.text, /has not reported its harness yet/);
});

test("an accepted change reaches the runner on its next claim, and the runner applies it over its own setting", async () => {
  // An operator's runner: a claim holds its credential only for a role that may take calls (a maintainer needs write access).
  const id = await reportingTaskRunner(db, "frank", 4, "operator");
  const frank = env("frank", "operator");
  const caller: Caller = { tokenId: id, login: "frank", role: "operator" };

  // Before any change the reply carries no tiers of the owner's: the runner keeps its own.
  assert.deepEqual((await claimOf(caller)).tiers, {});

  // Capped: the runner advertises no small tier.
  assert.equal((await call(frank, "set_runner_tiers", { runner: String(id), small: null })).result.isError, undefined);
  const capped = await claimOf(caller);
  assert.deepEqual(capped.tiers, { small: null });
  // The runner's own config.json says mid is haiku; the owner's null for small takes the tier away and leaves the rest.
  assert.equal(helper.modelsOf(helper.claudeAdapter, { tiers: { mid: "haiku" } }, capped.tiers).small, undefined);
  assert.equal(helper.modelsOf(helper.claudeAdapter, { tiers: { mid: "haiku" } }, capped.tiers).mid, "haiku");

  // Its own setting again: "" removes the entry, and the runner's default for small returns.
  assert.equal((await call(frank, "set_runner_tiers", { runner: String(id), small: "" })).result.isError, undefined);
  const back = await claimOf(caller);
  assert.deepEqual(back.tiers, {});
  assert.equal(helper.modelsOf(helper.claudeAdapter, { tiers: {} }, back.tiers).small, "haiku");

  // A model the owner names replaces the runner's own, whatever its config says.
  assert.equal((await call(frank, "set_runner_tiers", { runner: String(id), top: "claude-opus-5-5" })).result.isError, undefined);
  const named = await claimOf(caller);
  assert.equal(helper.modelsOf(helper.claudeAdapter, { tiers: { top: "sonnet" } }, named.tiers).top, "claude-opus-5-5");
});

test("a call runs the model its claim named: a tier the owner moved since, of any family, goes back unused", () => {
  // The lease pins the models of its claim. Sonnet on an Opus call is a mismatch too, not only a different version of it.
  const pins = { top: "opus", mid: "sonnet" } as const;
  assert.equal(helper.pinMismatch(pins, "top", "opus"), null);
  assert.match(String(helper.pinMismatch(pins, "top", "sonnet")), /top tier runs sonnet now, not the opus/);
  assert.match(String(helper.pinMismatch(pins, "top", undefined)), /runs no model now/);
  // A lease claimed before pins were kept has nothing to check against.
  assert.equal(helper.pinMismatch(undefined, "top", "sonnet"), null);
});

test("a tier the owner set to no model name is unavailable: the runner does not run its own model for it either", () => {
  // No silent fallback: the config's haiku for mid is not run for the owner's unusable setting; the tier says why.
  const plan = helper.tierPlan(helper.claudeAdapter, { tiers: { mid: "haiku" } }, { mid: "sonnet; rm" });
  assert.equal(plan.models.mid, undefined);
  assert.match(String(plan.unavailable.mid), /the owner's mid setting "sonnet; rm" is no model name/);
  // The other tiers keep their own models.
  assert.equal(plan.models.top, "opus");
  assert.equal(plan.unavailable.top, undefined);
});

test("all tiers null or unusable: no tier runs a model and each says why; a usable setting resumes the runner", () => {
  const none = helper.tierPlan(helper.claudeAdapter, {}, { top: null, mid: null, small: null });
  assert.deepEqual(none.models, {});
  assert.deepEqual(Object.keys(none.unavailable).sort(), ["mid", "small", "top"]);
  for (const t of ["top", "mid", "small"] as const) assert.match(String(none.unavailable[t]), new RegExp(`advertises no ${t} tier`));
  // An unusable setting on every tier is unavailable too, whatever the config maps for it.
  const bad = helper.tierPlan(helper.claudeAdapter, { tiers: { top: "opus", mid: "sonnet", small: "haiku" } }, { top: 7, mid: "", small: "x y" } as never);
  assert.deepEqual(bad.models, {});
  assert.match(String(bad.unavailable.top), /the owner's top setting 7 is no model name/);
  // Once one tier takes a model again, only the others stay unavailable.
  const back = helper.tierPlan(helper.claudeAdapter, {}, { top: "opus", mid: null, small: null });
  assert.deepEqual(back.models, { top: "opus" });
  assert.deepEqual(Object.keys(back.unavailable).sort(), ["mid", "small"]);
  // Absent from the owner's tiers is the runner's own setting again: every tier runs.
  assert.deepEqual(helper.tierPlan(helper.claudeAdapter, {}, {}).unavailable, {});
});

test("a tier's saved name of another harness is no model of this one: the tier takes none, with no fallback to the config's model", () => {
  // The runner changed harness: the owner's names from the other harness stay in the status. Each such tier says why, and the
  // config's own claude model for it (sonnet) is not run instead.
  const plan = helper.tierPlan(helper.claudeAdapter, { tiers: { top: "sonnet", mid: "haiku" } }, { top: "gpt-6.3-astra", mid: "luna", small: "claude-haiku-5-5" });
  assert.equal(plan.models.top, undefined);
  assert.match(String(plan.unavailable.top), /the owner's top setting "gpt-6.3-astra" is no claude model/);
  assert.equal(plan.models.mid, undefined);
  assert.match(String(plan.unavailable.mid), /the owner's mid setting "luna" is no claude model/);
  // A full id of this harness is its model, whatever the config says.
  assert.equal(plan.models.small, "claude-haiku-5-5");
  // The codex side: a claude name is no codex model, and the codex tier takes none of it.
  const codex = helper.tierPlan(helper.codexAdapter, {}, { top: "opus" });
  assert.equal(codex.models.top, undefined);
  assert.match(String(codex.unavailable.top), /the owner's top setting "opus" is no codex model/);
});

test("a lease keeps the pins the server leased it with, whatever models a repeated claim sent", () => {
  // The repeat sent the owner's moved model; the reply's pins are what the server leased, and they are what the lease checks.
  const sentAfterMove = { top: "claude-sonnet-5-5" } as const;
  assert.deepEqual(helper.leasePins({ top: "opus" }, sentAfterMove), { top: "opus" });
  // A reply without pins (an older server) keeps the models this claim sent.
  assert.deepEqual(helper.leasePins(undefined, { top: "opus" }), { top: "opus" });
});

test("a lease keeps the pins in the grammar the server takes in a claim, and refuses what no claim carries", () => {
  // The server takes any model name of 1 to 100 characters in a claim's tiers, so a pin in that grammar (opus[1m]) is kept as it is.
  assert.deepEqual(helper.leasePins({ top: "opus[1m]" }, {}), { top: "opus[1m]" });
  assert.deepEqual(helper.leasePins({ mid: "claude-sonnet-5-5", small: "x".repeat(100) }, {}), { mid: "claude-sonnet-5-5", small: "x".repeat(100) });
  for (const bad of [{}, "opus", null, { large: "opus" }, { top: 7 }, { top: "" }, { top: "x".repeat(101) }, []])
    assert.throws(() => helper.leasePins(bad, { top: "opus" }), /pin|pins/, JSON.stringify(bad));
});

test("a reply older than the tiers kept changes nothing; another runner's revisions do not compare with these", () => {
  const kept = helper.keepServedTiers({}, { tiers: { top: null }, tiersRev: 2 } as never, "runner-a");
  assert.deepEqual([kept.serverTiers, kept.serverTiersRev], [{ top: null }, 2]);
  assert.equal(helper.keepServedTiers(kept, { tiers: { top: "claude-opus-5-5" }, tiersRev: 1 } as never, "runner-a"), kept, "an older reply is dropped");
  assert.deepEqual(helper.keepServedTiers(kept, { tiers: { mid: "claude-sonnet-5-5" }, tiersRev: 1 } as never, "runner-b").serverTiers, { mid: "claude-sonnet-5-5" }, "another runner starts again");
  assert.equal(helper.keepServedTiers(kept, {} as never, "runner-a"), kept, "a reply without tiers (an older server) changes nothing");
  assert.equal(helper.keepServedTiers({}, { tiers: {} } as never, "runner-a").serverTiersRev, 0, "a reply without a revision is revision 0");
});

test("each change of the owner's tiers counts their revision up, and a change that changes nothing does not", async () => {
  const id = await reportingTaskRunner(db, "lou", 4, "maintainer");
  const lou = env("lou", "maintainer");
  const rev = async () => (await tiersOfRunner(db, "lou", id)).tiersRev;
  assert.equal(await rev(), 0, "no revision until the owner sets a tier");
  await call(lou, "set_runner_tiers", { runner: String(id), small: null });
  const first = await rev();
  await call(lou, "set_runner_tiers", { runner: String(id), mid: null });
  const second = await rev();
  assert.ok(first >= 1 && second > first, `revisions ${first} then ${second}`);
  await call(lou, "set_runner_tiers", { runner: String(id), mid: null });
  assert.equal(await rev(), second, "a change that stores the same tiers is not a new revision");
});

test("each change is audited with its tiers, and a change that changes nothing is not", async () => {
  const id = await reportingTaskRunner(db, "gus", 4, "maintainer");
  const gus = env("gus", "maintainer");
  const before = (await auditRows()).length;
  assert.equal((await call(gus, "set_runner_tiers", { runner: String(id), mid: null })).result.isError, undefined);
  const after = await auditRows();
  assert.equal(after.length, before + 1);
  const row = after.at(-1)!;
  assert.equal(row.login, "gus");
  assert.match(String(row.details), /"mid":null/);
  // The same change again stores the same tiers, so nothing is audited.
  assert.equal((await call(gus, "set_runner_tiers", { runner: String(id), mid: null })).result.isError, undefined);
  assert.equal((await auditRows()).length, before + 1);
  // A refused change is not audited either.
  assert.equal((await call(gus, "set_runner_tiers", { runner: String(id), top: "sonnet" })).result.isError, true);
  assert.equal((await auditRows()).length, before + 1);
});

test("overlapping changes to one runner both stick: each reads the stored tiers the other one left", async () => {
  // Two setters in flight at once (two dashboard tabs, or an MCP call beside the Connect page): neither may save over the other.
  const id = await reportingTaskRunner(db, "hal", 4, "maintainer");
  const before = (await auditRows()).length;
  await Promise.all([
    setRunnerTiers(db, "hal", id, { small: null }),
    setRunnerTiers(db, "hal", id, { mid: null }),
  ]);
  assert.deepEqual(await storedTiers(id), { small: null, mid: null });
  // Each change is audited once, and the later one's audit shows the tiers the earlier one had stored.
  const rows = (await auditRows()).slice(before);
  assert.equal(rows.length, 2);
  assert.ok(rows.some((r) => /"was":\{"small":null\}/.test(String(r.details))));
});

test("the runner list shows the tiers the owner set, beside the models the runner runs", async () => {
  const id = await reportingTaskRunner(db, "hana", 4, "maintainer");
  await call(env("hana", "maintainer"), "set_runner_tiers", { runner: String(id), small: null });
  const list = await call(env("hana", "maintainer"), "list_runners", {});
  assert.match(list.result.content[0]!.text, /small[^\n]*not advertised|not advertised/);
});

test("the runner list shows the models each tier runs, as the runner reported them", async () => {
  // reportingTaskRunner reports top opus, mid sonnet and small haiku: the list carries them beside the owner's tiers.
  await reportingTaskRunner(db, "nia", 4, "maintainer");
  const list = await call(env("nia", "maintainer"), "list_runners", {});
  assert.match(list.result.content[0]!.text, /"models": "[^"]*top opus[^"]*small haiku[^"]*"/);
});

test("a tier the owner took away is not eligible, even on a claim that still names its model", () => {
  const claim = { tiers: { top: "opus", mid: "sonnet", small: "haiku" }, harness: "claude" as const };
  const accepted = { top: ["opus"], mid: ["sonnet"], small: ["haiku"] };
  const offered = (stored: ServedTiers) => [...claimTiers(claim, accepted, {}, stored)].sort();
  assert.deepEqual(offered({ small: null }), ["mid", "top"]);
  assert.deepEqual(offered({}), ["mid", "small", "top"]);
  // A stored model is no reason to drop the tier: the claim's own model still serves it.
  assert.deepEqual(offered({ small: "haiku" }), ["mid", "small", "top"]);
});

test("the tiers endpoint refuses empty, null and invalid input with a 400 and stores nothing", async () => {
  const id = await reportingTaskRunner(db, "ivy", 4, "maintainer");
  const user = { login: "ivy", role: "maintainer", canWrite: async () => true, canRead: async () => true } as never;
  const post = (json: unknown) => runnersApi.tiers(db, { method: "POST", path: "/api/runners/tiers", params: {}, query: new URLSearchParams(), form: new URLSearchParams(), json, user, csrf: "", nonce: "" } as never);
  const refused = (json: unknown, why: RegExp) =>
    assert.rejects(post(json), (e: unknown) => e instanceof HttpError && e.status === 400 && why.test(e.message), JSON.stringify(json));
  await refused(undefined, /the body must be a JSON object/);
  await refused({ id, tiers: null }, /tiers must be an object/);
  await refused({ id, tiers: [] }, /tiers must be an object/);
  await refused({ id, tiers: {} }, /name at least one tier/);
  await refused({ id, tiers: { top: 7 } }, /top: a model name/);
  await refused({ id, tiers: { huge: "opus" } }, /unknown tier huge/);
  await refused({ id, tiers: { small: null }, extra: 1 }, /unknown setting extra/);
  await refused({ id: "ivy", tiers: { small: null } }, /id must be a Task Runner id/);
  await refused({ id, tiers: { top: "x".repeat(65) } }, /a model name of up to 64 characters/);
  assert.equal(await storedTiers(id), null);
  // The same endpoint takes a valid null, and the stored setting reads back as it was sent.
  await post({ id, tiers: { small: null } });
  assert.deepEqual(await storedTiers(id), { small: null });
});

test("a tier the owner set to null is not offered, though the runner still reports its model until its next status", async () => {
  // The runner reports top, mid and small; the owner takes small away. Routing reads the snapshot's models, so small must not be offered.
  const id = await reportingTaskRunner(db, "jo", 4, "maintainer");
  assert.equal((await call(env("jo", "maintainer"), "set_runner_tiers", { runner: String(id), small: null })).result.isError, undefined);
  const row = (await loadRunnerSnapshot(db, Date.now())).runners.find((r) => r.tokenId === id)!;
  const offered = tiersOf(row.models, await acceptedModels(db));
  assert.ok(offered.has("mid"), "a tier the owner left alone is still offered");
  assert.equal(offered.has("small"), false);
  assert.equal(row.models.small, undefined);
});

test("a claim whose only tier the owner set to none gets an empty reply with the tiers and their revision, not a refusal, so the runner learns them", async () => {
  // A claim of one tier (top), which the owner has set to no model: no tier takes calls. The reply must still carry the owner's tiers and
  // revision; a 400 would leave the runner with neither and make it retry.
  const id = await reportingTaskRunner(db, "lee", 4, "operator");
  const lee = env("lee", "operator");
  assert.equal((await call(lee, "set_runner_tiers", { runner: String(id), top: null })).result.isError, undefined);
  const caller: Caller = { tokenId: id, login: "lee", role: "operator" };
  const reply = await claimCall(db, caller, { requestId: `tiers-single-${id}-${Math.random().toString(36).slice(2)}`, protocol: PROTOCOL_VERSION, helperVersion: "1.19.0", harness: "claude", harnessVersion: "2.1.323", tiers: { top: "opus" } }, async () => true, Date.now());
  assert.equal(reply.lease, null);
  assert.ok(reply.reason, "the empty reply says why");
  assert.deepEqual(reply.tiers, { top: null }, "the owner's tiers ride along");
  assert.ok((reply.tiersRev ?? 0) > 0, "and their revision");
});

test("a change that would leave every tier not advertised is refused, alone or as the last of several", async () => {
  const id = await reportingTaskRunner(db, "kit", 4, "maintainer");
  const kit = env("kit", "maintainer");
  const refused = await call(kit, "set_runner_tiers", { runner: String(id), top: null, mid: null, small: null });
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0]!.text, /every tier would be not advertised/);
  assert.equal(await storedTiers(id), null);

  assert.equal((await call(kit, "set_runner_tiers", { runner: String(id), small: null })).result.isError, undefined);
  const last = await call(kit, "set_runner_tiers", { runner: String(id), top: null, mid: null });
  assert.equal(last.result.isError, true);
  assert.deepEqual(await storedTiers(id), { small: null }, "the refused change stores nothing");
  // A tier given back to the runner's own setting is not a null, so the change is accepted.
  assert.equal((await call(kit, "set_runner_tiers", { runner: String(id), top: "" })).result.isError, undefined);
});

test("a repeated claim id sends its first try's models for as long as the server keeps its reply, and the current ones after", () => {
  const sent = new Map<string, { at: number; models: Partial<Record<"top" | "mid" | "small", string>> }>();
  assert.deepEqual(helper.claimModelsFor(sent, "r1", { small: "haiku" }, 0), { small: "haiku" });
  // Within the TTL the repeat sends the first try's models, though the owner has moved the tier since.
  assert.deepEqual(helper.claimModelsFor(sent, "r1", { small: "opus" }, helper.CLAIM_ID_TTL_MS - 1), { small: "haiku" });
  // The TTL runs from the first try, not from the repeat: past it the server has forgotten the id, so the repeat is a new claim.
  assert.deepEqual(helper.claimModelsFor(sent, "r1", { small: "opus" }, helper.CLAIM_ID_TTL_MS + 1), { small: "opus" });
  assert.equal(sent.has("r1"), true);
});

test("ids past their TTL leave the cache, so it does not grow with every claim", () => {
  const sent = new Map<string, { at: number; models: Partial<Record<"top" | "mid" | "small", string>> }>();
  helper.claimModelsFor(sent, "old", { small: "haiku" }, 0);
  helper.claimModelsFor(sent, "new", { small: "haiku" }, helper.CLAIM_ID_TTL_MS);
  assert.equal(sent.has("old"), false);
  assert.equal(sent.has("new"), true);
});

test("the owner's tiers overlay a copy: the adapter's own models and the config are not changed by it", () => {
  const shared: Partial<Record<"top" | "mid" | "small", string>> = { top: "opus", mid: "sonnet", small: "haiku" };
  const adapter = { ...helper.claudeAdapter, models: () => shared };
  const cfg = { tiers: { mid: "haiku" } };
  const served = { small: null, top: "sonnet" } as const;
  assert.equal(helper.modelsOf(adapter as never, cfg as never, served).small, undefined);
  assert.equal(helper.modelsOf(adapter as never, cfg as never, served).small, undefined, "the same again");
  assert.equal(shared.small, "haiku", "the adapter's object is not changed");
  assert.deepEqual(cfg, { tiers: { mid: "haiku" } }, "the config is not changed");
  assert.deepEqual(served, { small: null, top: "sonnet" });
});

sandboxed("a lease whose tier the owner moved since its claim is released by the runner, with the pinned model's reason", async () => {
  // Stub server: the call's bundle, and the release the runner sends. The harness is a stub binary; the pin check stops the run before it.
  const dir = mkdtempSync(join(SCRATCH, "release-"));
  const releases: { id: number; reason: string; moved: boolean }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/remote/bundle") res.end(JSON.stringify({ callId: 7, stdin: "", mounts: [], mcpServers: [], tier: "small", hints: { claude: { args: [] } } }));
      else if (req.url === "/api/remote/release") { const b = JSON.parse(body); releases.push({ id: 0, reason: String(b.reason), moved: b.moved === true }); res.end("{}"); }
      else res.end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bin = join(dir, "claude");
  writeFileSync(bin, "#!/bin/sh\necho '2.1.323 (Claude Code)'\n");
  chmodSync(bin, 0o755);
  // The runner's own state lives under XDG dirs of this test (and a HOME with no legacy directory), restored after.
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  process.env.HOME = join(dir, "home");
  mkdirSync(process.env.HOME, { recursive: true });
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  const leaseDir = join(dir, "config", "autocraft-runner", "leases");
  const writeLease = (id: number, pins: Record<string, string>) => {
    mkdirSync(leaseDir, { recursive: true });
    // A macOS runner refuses a lease with no slot or root before it checks the pins (runLease): the fixture names both on every
    // platform, and `slotHeld` keeps a macOS run from taking a real slot of the user's cache (the slot is not what this checks).
    writeFileSync(join(leaseDir, `${id}.json`), JSON.stringify({ secret: `s${id}`, title: `job ${id}`, requiredHelper: "1.0.0", server: base, claimedAt: Date.now(), slot: 1, root: join(dir, "root"), pins }));
  };
  const cfg = { claudeBin: bin, claudeToken: "test-token" } as never;
  try {
    // The owner moved small from haiku (the call's claim) to opus: the runner has opus, not the pinned model, so the call goes back.
    writeLease(41, { small: "opus" });
    const moved = await helper.runLease(cfg, 41, { slotHeld: true });
    assert.equal(moved.state, "released");
    assert.equal(moved.noStrike, true, "a lease that goes back for the owner's tiers is not counted against the runner");
    assert.match(releases.at(-1)!.reason, /the small tier runs haiku now, not the opus its call was claimed for/);
    assert.equal(releases.at(-1)!.moved, true, "the server is told the tiers moved: no skip for this runner");
    assert.equal(existsSync(join(leaseDir, "41.json")), false, "the released lease is dropped");

    // The owner took small away since the claim: the runner runs no model for it, which is also a mismatch.
    mkdirSync(join(dir, "cache", "autocraft-runner"), { recursive: true });
    writeFileSync(join(dir, "cache", "autocraft-runner", "status.json"), JSON.stringify({ serverTiers: { small: null } }));
    writeLease(42, { small: "haiku" });
    const taken = await helper.runLease(cfg, 42, { slotHeld: true });
    assert.equal(taken.state, "released");
    assert.match(releases.at(-1)!.reason, /the small tier runs no model now, not the haiku/);
    assert.equal(releases.at(-1)!.moved, true);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise<void>((r) => server.close(() => r()));
  }
});

sandboxed("a runner with no tier to take calls reports why, claims nothing, and resumes from the owner's tiers in a status reply", async () => {
  // Stub server: the status reply carries the owner's tiers (the variable `served`), and every claim is counted. No call is queued.
  const dir = mkdtempSync(join(SCRATCH, "unavailable-"));
  const claims: string[] = [];
  let served: Record<string, unknown> = { top: null, mid: null, small: null };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/remote/status") res.end(JSON.stringify({ ok: true, reserve: { fiveHour: 0, weekly: 0 }, tiers: served }));
      else if (req.url === "/api/remote/claim") { claims.push(body); res.end(JSON.stringify({ lease: null, retryAfter: 15, reserve: { fiveHour: 0, weekly: 0 }, tiers: served })); }
      else { res.statusCode = 404; res.end("{}"); }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bin = join(dir, "claude");
  writeFileSync(bin, "#!/bin/sh\necho '2.1.323 (Claude Code)'\n");
  chmodSync(bin, 0o755);
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  process.env.HOME = join(dir, "home");
  mkdirSync(process.env.HOME, { recursive: true });
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  // A paused runner reads no usage, so the check stops at readiness and never asks the provider.
  mkdirSync(join(dir, "config", "autocraft-runner"), { recursive: true });
  writeFileSync(join(dir, "config", "autocraft-runner", "control.json"), JSON.stringify({ pause: { until: null, at: Date.now() } }));
  const cfg = { claudeBin: bin, claudeToken: "test-token", server: base, agentToken: "acrun_test" } as never;
  try {
    // The first check reports to the server, whose reply carries the owner's tiers (all null); the next check reads them.
    await helper.checkReady(cfg);
    // All three tiers null: unavailable, with each tier's reason and no model.
    const none = await helper.checkReady(cfg);
    assert.equal(none.readiness, "unavailable");
    assert.deepEqual(none.models, {});
    assert.match(String(none.reason), /top: its owner advertises no top tier/);

    // A claim takes nothing: held with the same readiness, and the server gets no claim.
    const held = await helper.claimOnce(cfg, undefined, false, "unavailable-claim-0001");
    assert.ok("held" in held);
    assert.equal(held.held.readiness, "unavailable");
    assert.equal(claims.length, 0, "no claim reached the server");

    // An invalid setting is unavailable too, and names its tier: no model is run for it, and no claim is sent.
    served = { top: "sonnet; rm", mid: null, small: null };
    await helper.checkReady(cfg);
    const bad = await helper.checkReady(cfg);
    assert.equal(bad.readiness, "unavailable");
    assert.deepEqual(bad.models, {});
    assert.match(String(bad.reason), /top: the owner's top setting "sonnet; rm" is no model name/);
    const badHeld = await helper.claimOnce(cfg, undefined, false, "unavailable-claim-0002");
    assert.ok("held" in badHeld);
    assert.equal(badHeld.held.readiness, "unavailable");
    assert.equal(claims.length, 0, "an invalid setting sends no claim");

    // The owner sets the tiers again: the next status reply carries them, and the check after it resumes the runner, no restart.
    served = {};
    await helper.checkReady(cfg);
    const resumed = await helper.checkReady(cfg);
    assert.notEqual(resumed.readiness, "unavailable");
    assert.ok(Object.keys(resumed.models).length > 0, "the runner's own models are back");

    // Control: the pause still holds the claim, and it is the reason now, not the tiers.
    const paused = await helper.claimOnce(cfg, undefined, false, "resumed-claim-0001");
    assert.ok("held" in paused);
    assert.equal(paused.held.readiness, "paused");
    assert.equal(claims.length, 0, "the pause holds the claim");

    // Positive control: with the pause lifted and a fresh usage reading cached (no provider call), the same runner sends its claim
    // with its own models, so the no-claim assertions above are not passing for want of a claim path.
    writeFileSync(join(dir, "config", "autocraft-runner", "control.json"), "{}");
    mkdirSync(join(dir, "cache", "autocraft-runner"), { recursive: true });
    const window = (kind: string) => ({ kind, usedPercent: 0, resetsAt: null });
    writeFileSync(join(dir, "cache", "autocraft-runner", "usage.json"), JSON.stringify({ harness: "claude", models: [...new Set(Object.values(resumed.models))], reading: { at: Date.now(), windows: [window("five_hour"), window("weekly")] } }));
    const taken = await helper.claimOnce(cfg, undefined, false, "resumed-claim-0002");
    assert.ok(!("held" in taken), "the resumed runner takes the claim path");
    assert.equal(claims.length, 1, "one claim reached the server");
    assert.deepEqual(JSON.parse(claims[0]!).tiers, resumed.models, "and it names the runner's own models");
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise<void>((r) => server.close(() => r()));
  }
});

sandboxed("a lease whose pins the runner cannot check goes back to the server at once, and no lease file is kept", async () => {
  const dir = mkdtempSync(join(SCRATCH, "lease-refused-"));
  const claims: string[] = [];
  const releases: string[] = [];
  const reserve = { fiveHour: 0, weekly: 0 };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/remote/status") res.end(JSON.stringify({ ok: true, reserve }));
      else if (req.url === "/api/remote/claim") {
        claims.push(body);
        // A pin longer than any claim's model name: the runner cannot check the lease it would keep.
        res.end(JSON.stringify({ lease: { id: 56, secret: "s56", title: "job 56", requiredHelper: "1.0.0", pins: { top: "x".repeat(101) } }, reserve }));
      } else if (req.url === "/api/remote/release") { releases.push(body); res.end("{}"); }
      else { res.statusCode = 404; res.end("{}"); }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bin = join(dir, "claude");
  writeFileSync(bin, "#!/bin/sh\necho '2.1.323 (Claude Code)'\n");
  chmodSync(bin, 0o755);
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  process.env.HOME = join(dir, "home");
  mkdirSync(process.env.HOME, { recursive: true });
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  const cfg = { claudeBin: bin, claudeToken: "test-token", server: base, agentToken: "acrun_test" } as never;
  try {
    mkdirSync(join(dir, "cache", "autocraft-runner"), { recursive: true });
    const window = (kind: string) => ({ kind, usedPercent: 0, resetsAt: null });
    const models = helper.tierPlan(helper.claudeAdapter, {}, {}).models;
    writeFileSync(join(dir, "cache", "autocraft-runner", "usage.json"), JSON.stringify({ harness: "claude", models: [...new Set(Object.values(models))], reading: { at: Date.now(), windows: [window("five_hour"), window("weekly")] } }));
    await assert.rejects(helper.claimOnce(cfg, undefined, false, "lease-refused-0001"), /pin/);
    assert.equal(claims.length, 1, "the claim reached the server");
    assert.equal(releases.length, 1, "the lease went back to the server");
    assert.match(JSON.parse(releases[0]!).reason, /cannot be checked/);
    assert.equal(existsSync(join(dir, "config", "autocraft-runner", "leases", "56.json")), false, "no lease file is kept");
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise<void>((r) => server.close(() => r()));
  }
});

sandboxed("a claim reply delayed past a newer status does not undo the owner's newer tiers", async () => {
  // The claim is answered with the tiers of its own moment (revision 1). The owner then takes top away (revision 2), a status carries
  // that to the runner, and only after it does the claim's reply arrive.
  const dir = mkdtempSync(join(SCRATCH, "tier-order-"));
  const claims: string[] = [];
  let served: Record<string, unknown> = { top: "claude-opus-5-5" };
  let rev = 1;
  const held: { send?: () => void } = {};
  // The runner's default reserve, so a reply raises nothing and the check after a claim reads no usage.
  const reserve = { fiveHour: 20, weekly: 20 };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/remote/status") res.end(JSON.stringify({ ok: true, reserve, tiers: served, tiersRev: rev }));
      else if (req.url === "/api/remote/claim") {
        claims.push(body);
        const reply = JSON.stringify({ lease: null, retryAfter: 15, reserve, tiers: served, tiersRev: rev });
        // Held until the test lets it go: the reply of a claim the server answered before the owner's change.
        held.send = () => res.end(reply);
      } else { res.statusCode = 404; res.end("{}"); }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bin = join(dir, "claude");
  writeFileSync(bin, "#!/bin/sh\necho '2.1.323 (Claude Code)'\n");
  chmodSync(bin, 0o755);
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  process.env.HOME = join(dir, "home");
  mkdirSync(process.env.HOME, { recursive: true });
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  const control = join(dir, "config", "autocraft-runner", "control.json");
  const statusFile = join(dir, "cache", "autocraft-runner", "status.json");
  const readStatus = () => JSON.parse(readFileSync(statusFile, "utf8")) as { serverTiers?: unknown; serverTiersRev?: number };
  const until = async (ok: () => boolean) => { for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok(), "the condition came true"); };
  const cfg = { claudeBin: bin, claudeToken: "test-token", server: base, agentToken: "acrun_test" } as never;
  try {
    mkdirSync(join(dir, "cache", "autocraft-runner"), { recursive: true });
    const window = (kind: string) => ({ kind, usedPercent: 0, resetsAt: null });
    // The first check runs before any status, so it reads the runner's own models: the usage cache names exactly those.
    const own = [...new Set(Object.values(helper.tierPlan(helper.claudeAdapter, {}, {}).models))];
    writeFileSync(join(dir, "cache", "autocraft-runner", "usage.json"), JSON.stringify({ harness: "claude", models: own, reading: { at: Date.now(), windows: [window("five_hour"), window("weekly")] } }));
    const pending = helper.claimOnce(cfg, undefined, false, "tier-order-0001");
    await until(() => claims.length === 1 && held.send !== undefined);
    // The owner takes every tier away. The paused runner's status goes out now, and its reply carries revision 2.
    served = { top: null, mid: null, small: null };
    rev = 2;
    mkdirSync(join(dir, "config", "autocraft-runner"), { recursive: true });
    writeFileSync(control, JSON.stringify({ pause: { until: null, at: Date.now() } }));
    await helper.checkReady(cfg);
    assert.deepEqual(readStatus().serverTiers, { top: null, mid: null, small: null }, "the status carried the owner's change");
    // Now the claim's reply, with the tiers it was answered with, arrives.
    held.send!();
    await pending;
    assert.deepEqual(readStatus().serverTiers, { top: null, mid: null, small: null }, "the older claim reply does not undo the newer tiers");
    assert.equal(readStatus().serverTiersRev, 2);
    writeFileSync(control, "{}");
    assert.equal((await helper.checkReady(cfg)).readiness, "unavailable", "the runner still takes the owner's newer nulls");
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise<void>((r) => server.close(() => r()));
  }
});

sandboxed("a claim sent with the bearer credential and answered after the upgrade to a service token does not undo newer tiers", async () => {
  // A claim goes out with the bearer credential and is held. A status then upgrades the runner to a service token (the reply carries
  // it) and brings revision 2. A status sent with the service token follows, and only after it does the claim's reply (revision 1) arrive.
  const dir = mkdtempSync(join(SCRATCH, "tier-upgrade-"));
  const claims: string[] = [];
  const claimAuth: string[] = [];
  const statusAuth: string[] = [];
  let upgraded = false;
  let served: Record<string, unknown> = { top: "claude-opus-5-5" };
  let rev = 1;
  const held: { send?: () => void } = {};
  const reserve = { fiveHour: 20, weekly: 20 };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      const bearer = String(req.headers.authorization ?? "").startsWith("Bearer ");
      if (req.url === "/api/remote/status") {
        statusAuth.push(bearer ? "bearer" : "service");
        // Only the revision-2 status upgrades, so the claim the runner sends first still goes with the bearer credential.
        const credential = bearer && !upgraded && rev === 2 ? { clientId: "0123abcd.access", clientSecret: "cfsecret-0123456789abcdef" } : undefined;
        if (credential) upgraded = true;
        res.end(JSON.stringify({ ok: true, reserve, tiers: served, tiersRev: rev, ...(credential && { credential }) }));
      } else if (req.url === "/api/remote/claim") {
        claims.push(body);
        claimAuth.push(bearer ? "bearer" : "service");
        const reply = JSON.stringify({ lease: null, retryAfter: 15, reserve, tiers: served, tiersRev: rev });
        held.send = () => res.end(reply);
      } else { res.statusCode = 404; res.end("{}"); }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bin = join(dir, "claude");
  writeFileSync(bin, "#!/bin/sh\necho '2.1.323 (Claude Code)'\n");
  chmodSync(bin, 0o755);
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  process.env.HOME = join(dir, "home");
  mkdirSync(process.env.HOME, { recursive: true });
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  const runnerConfig = join(dir, "config", "autocraft-runner");
  const control = join(runnerConfig, "control.json");
  const credentials = join(runnerConfig, "credentials.json");
  const statusFile = join(dir, "cache", "autocraft-runner", "status.json");
  const readStatus = () => JSON.parse(readFileSync(statusFile, "utf8")) as { serverTiers?: unknown; serverTiersRev?: number };
  const until = async (ok: () => boolean) => { for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok(), "the condition came true"); };
  const cfg = { claudeBin: bin, claudeToken: "test-token", server: base } as never;
  try {
    mkdirSync(join(dir, "cache", "autocraft-runner"), { recursive: true });
    mkdirSync(runnerConfig, { recursive: true });
    writeFileSync(credentials, JSON.stringify({ server: base, state: "approved", label: "t", credential: "acrun_test" }));
    writeFileSync(join(runnerConfig, "config.json"), JSON.stringify({ server: base }));
    const window = (kind: string) => ({ kind, usedPercent: 0, resetsAt: null });
    const own = [...new Set(Object.values(helper.tierPlan(helper.claudeAdapter, {}, {}).models))];
    writeFileSync(join(dir, "cache", "autocraft-runner", "usage.json"), JSON.stringify({ harness: "claude", models: own, reading: { at: Date.now(), windows: [window("five_hour"), window("weekly")] } }));
    const pending = helper.claimOnce(cfg, undefined, false, "tier-upgrade-0001");
    await until(() => claims.length === 1 && held.send !== undefined);
    assert.deepEqual(claimAuth, ["bearer"], "the claim went out with the bearer credential");
    // The owner takes every tier away; a status sent with the bearer credential upgrades the runner to a service token.
    served = { top: null, mid: null, small: null };
    rev = 2;
    writeFileSync(control, JSON.stringify({ pause: { until: null, at: Date.now() } }));
    await helper.checkReady(cfg);
    assert.equal(JSON.parse(readFileSync(credentials, "utf8")).clientId, "0123abcd.access", "the runner moved to the service token");
    // The next status goes out with the service token, and the claim's reply is still in flight.
    writeFileSync(control, "{}");
    await helper.checkReady(cfg);
    assert.deepEqual(statusAuth.slice(-2), ["bearer", "service"], "a status went out with each credential");
    assert.deepEqual(readStatus().serverTiers, { top: null, mid: null, small: null });
    // The claim (sent with the bearer credential) is answered with revision 1 only now.
    held.send!();
    await pending;
    assert.deepEqual(readStatus().serverTiers, { top: null, mid: null, small: null }, "the delayed claim reply does not undo the newer tiers");
    assert.equal(readStatus().serverTiersRev, 2);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("a reply sent for a runner approved again since is superseded: it keeps no tiers, and a reply of the same runner is still kept", async () => {
  // The identity is taken when the request goes out (runnerIdentity), so a reply that comes back after a new approval is checked
  // against the old one and changes nothing; the previous runner's tiers are reset by the approval. A same-runner upgrade (a bearer
  // credential moved to a service token) keeps the identity, so its replies are kept as before.
  const dir = mkdtempSync(join(SCRATCH, "tier-supersede-"));
  const saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  const server = "https://autocraft.example";
  const statusFile = join(dir, "cache", "autocraft-runner", "status.json");
  const readStatus = () => JSON.parse(readFileSync(statusFile, "utf8")) as { serverTiers?: unknown; serverTiersRev?: number };
  try {
    helper.approve({ server, credential: "acrun_first", label: "first", runner: true });
    // The first runner's reply is kept.
    const first = helper.runnerIdentity();
    assert.equal(helper.takeServedTiers({ tiers: { top: null }, tiersRev: 1 } as never, first), true);
    assert.deepEqual(readStatus().serverTiers, { top: null });

    // A status goes out for the first runner; a new approval comes before its reply.
    const sentFor = helper.runnerIdentity();
    helper.approve({ server, credential: "acrun_second", label: "second", runner: true });
    assert.equal(readStatus().serverTiers, undefined, "the approval resets the previous runner's tiers");
    assert.notEqual(helper.runnerIdentity(), sentFor, "the approval starts a new runner");
    // The delayed reply for the first runner, with a newer revision than anything kept, is rejected.
    assert.equal(helper.takeServedTiers({ tiers: { mid: null }, tiersRev: 9 } as never, sentFor), false);
    assert.equal(readStatus().serverTiers, undefined, "the superseded reply keeps no tiers for the new runner");

    // Control: the same runner, upgraded from a bearer credential to a service token, keeps its identity, so its replies still count.
    writeFileSync(join(dir, "config", "autocraft-runner", "credentials.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "config", "autocraft-runner", "credentials.json"), "utf8")), credential: "acrun_upgrading" }));
    const upgrading = helper.runnerIdentity();
    helper.takeUpgrade(server, { ok: true, reserve: { fiveHour: 0, weekly: 0 }, credential: { clientId: "0123abcd.access", clientSecret: "cfsecret-0123456789abcdef" } } as never, "acrun_upgrading");
    assert.equal(helper.runnerIdentity(), upgrading, "the upgrade keeps the runner");
    assert.equal(helper.takeServedTiers({ tiers: { top: null }, tiersRev: 2 } as never, upgrading), true, "a reply of the same runner after the upgrade is kept");
    assert.deepEqual([readStatus().serverTiers, readStatus().serverTiersRev], [{ top: null }, 2]);
    assert.equal(helper.takeServedTiers({ tiers: { top: "opus" }, tiersRev: 1 } as never, upgrading), true);
    assert.deepEqual(readStatus().serverTiers, { top: null }, "an older reply of the same runner is still dropped");
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

sandboxed("a claim reply that comes back after a new approval keeps no tiers and takes no lease for the runner it was not sent to", async () => {
  // A claim goes out with the first runner's credential and is held. The runner is approved again, then the held reply arrives with
  // the owner's tiers and a lease. Neither is kept: the claim returns as held, and the status file holds no tiers of the old owner.
  const dir = mkdtempSync(join(SCRATCH, "claim-supersede-"));
  const claims: string[] = [];
  const held: { send?: () => void } = {};
  const reserve = { fiveHour: 20, weekly: 20 };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/remote/status") res.end(JSON.stringify({ ok: true, reserve }));
      else if (req.url === "/api/remote/claim") {
        claims.push(body);
        held.send = () => res.end(JSON.stringify({ lease: { id: 56, secret: "s56", title: "job 56", requiredHelper: "1.0.0" }, retryAfter: 15, reserve, tiers: { top: null }, tiersRev: 5 }));
      } else if (req.url === "/api/remote/release") res.end("{}");
      else { res.statusCode = 404; res.end("{}"); }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bin = join(dir, "claude");
  writeFileSync(bin, "#!/bin/sh\necho '2.1.323 (Claude Code)'\n");
  chmodSync(bin, 0o755);
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  process.env.HOME = join(dir, "home");
  mkdirSync(process.env.HOME, { recursive: true });
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  const statusFile = join(dir, "cache", "autocraft-runner", "status.json");
  const readStatus = () => JSON.parse(readFileSync(statusFile, "utf8")) as { serverTiers?: unknown; serverTiersRev?: number };
  const until = async (ok: () => boolean) => { for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok(), "the condition came true"); };
  const cfg = { claudeBin: bin, claudeToken: "test-token", server: base, agentToken: "acrun_first" } as never;
  try {
    mkdirSync(join(dir, "cache", "autocraft-runner"), { recursive: true });
    helper.approve({ server: base, credential: "acrun_first", label: "first", runner: true });
    const window = (kind: string) => ({ kind, usedPercent: 0, resetsAt: null });
    const own = [...new Set(Object.values(helper.tierPlan(helper.claudeAdapter, {}, {}).models))];
    writeFileSync(join(dir, "cache", "autocraft-runner", "usage.json"), JSON.stringify({ harness: "claude", models: own, reading: { at: Date.now(), windows: [window("five_hour"), window("weekly")] } }));
    const pending = helper.claimOnce(cfg, undefined, false, "claim-supersede-0001");
    await until(() => claims.length === 1 && held.send !== undefined);
    helper.approve({ server: base, credential: "acrun_second", label: "second", runner: true });
    held.send!();
    const out = await pending;
    assert.ok("held" in out, "the superseded claim returns as held, not as a lease");
    assert.equal(readStatus().serverTiers, undefined, "the old owner's tiers are not kept for the new runner");
    assert.equal(existsSync(join(dir, "config", "autocraft-runner", "leases")), false, "no lease file is kept for the superseded reply");
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise<void>((r) => server.close(() => r()));
  }
});

sandboxed("a new approval while a claim is checked, before it is sent: the claim goes out with no login, and no lease of that runner is kept", async () => {
  // The check before a claim reports its status to the server. That status request is where the new approval comes in, so the
  // approval lands after the claim started with the first runner's login and before it is sent. The claim must not be sent with
  // that login: it returns as held, and a lease the old runner would have been given (non-null here, if it were sent) is kept nowhere.
  const dir = mkdtempSync(join(SCRATCH, "claim-predispatch-"));
  const claims: string[] = [];
  let approved = false;
  const reserve = { fiveHour: 20, weekly: 20 };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/remote/status") {
        if (!approved) { approved = true; helper.approve({ server: base, credential: "acrun_second", label: "second", runner: true }); }
        res.end(JSON.stringify({ ok: true, reserve }));
      } else if (req.url === "/api/remote/claim") {
        claims.push(body);
        res.end(JSON.stringify({ lease: { id: 57, secret: "s57", title: "job 57", requiredHelper: "1.0.0" }, reserve, tiers: { top: null }, tiersRev: 5 }));
      } else if (req.url === "/api/remote/release") res.end("{}");
      else { res.statusCode = 404; res.end("{}"); }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bin = join(dir, "claude");
  writeFileSync(bin, "#!/bin/sh\necho '2.1.323 (Claude Code)'\n");
  chmodSync(bin, 0o755);
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  process.env.HOME = join(dir, "home");
  mkdirSync(process.env.HOME, { recursive: true });
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  const cfg = { claudeBin: bin, claudeToken: "test-token", server: base, agentToken: "acrun_first" } as never;
  try {
    mkdirSync(join(dir, "cache", "autocraft-runner"), { recursive: true });
    helper.approve({ server: base, credential: "acrun_first", label: "first", runner: true });
    const window = (kind: string) => ({ kind, usedPercent: 0, resetsAt: null });
    const own = [...new Set(Object.values(helper.tierPlan(helper.claudeAdapter, {}, {}).models))];
    writeFileSync(join(dir, "cache", "autocraft-runner", "usage.json"), JSON.stringify({ harness: "claude", models: own, reading: { at: Date.now(), windows: [window("five_hour"), window("weekly")] } }));
    const out = await helper.claimOnce(cfg, undefined, false, "claim-predispatch-0001");
    assert.equal(approved, true, "positive control: the approval landed during the pre-claim status report");
    assert.ok("held" in out, "the claim returns as held, not as a lease");
    assert.equal(claims.length, 0, "no claim goes out with the login the runner had when it started");
    assert.equal(existsSync(join(dir, "config", "autocraft-runner", "leases")), false, "no lease is kept for the runner the claim was started with");
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise<void>((r) => server.close(() => r()));
  }
});

sandboxed("a 409 to a claim sent before a new approval writes no refusal for the runner approved since; a 409 to the current runner still does", async () => {
  // A 409 is the server refusing this helper's protocol: the refusal is recorded for the runner the claim was sent for. One that
  // comes back after a new approval must not mark the new runner refused; the same refusal to the current runner still does.
  const dir = mkdtempSync(join(SCRATCH, "claim-409-"));
  const delayed: ServerResponse[] = [];
  let rejecting = false;
  const reserve = { fiveHour: 20, weekly: 20 };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/remote/status") res.end(JSON.stringify({ ok: true, reserve }));
      else if (req.url === "/api/remote/claim") {
        if (rejecting) { res.statusCode = 409; res.end(JSON.stringify({ error: "protocol refused" })); } else delayed.push(res);
      } else if (req.url === "/api/remote/release") res.end("{}");
      else { res.statusCode = 404; res.end("{}"); }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bin = join(dir, "claude");
  writeFileSync(bin, "#!/bin/sh\necho '2.1.323 (Claude Code)'\n");
  chmodSync(bin, 0o755);
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  process.env.HOME = join(dir, "home");
  mkdirSync(process.env.HOME, { recursive: true });
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  const statusFile = join(dir, "cache", "autocraft-runner", "status.json");
  const readStatus = () => JSON.parse(readFileSync(statusFile, "utf8")) as { refused?: { reason: string } };
  const until = async (ok: () => boolean) => { for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok(), "the condition came true"); };
  const refusedHere = (e: unknown) => e instanceof Error && /HTTP 409/.test(e.message);
  const cfg = { claudeBin: bin, claudeToken: "test-token", server: base, agentToken: "acrun_first" } as never;
  try {
    mkdirSync(join(dir, "cache", "autocraft-runner"), { recursive: true });
    helper.approve({ server: base, credential: "acrun_first", label: "first", runner: true });
    const window = (kind: string) => ({ kind, usedPercent: 0, resetsAt: null });
    const own = [...new Set(Object.values(helper.tierPlan(helper.claudeAdapter, {}, {}).models))];
    writeFileSync(join(dir, "cache", "autocraft-runner", "usage.json"), JSON.stringify({ harness: "claude", models: own, reading: { at: Date.now(), windows: [window("five_hour"), window("weekly")] } }));
    const pending = helper.claimOnce(cfg, undefined, false, "claim-409-0001");
    await until(() => delayed.length === 1);
    helper.approve({ server: base, credential: "acrun_second", label: "second", runner: true });
    // The refusal comes back now, after the approval; the claim's retries with older protocols are refused at once.
    rejecting = true;
    for (const res of delayed.splice(0)) { res.statusCode = 409; res.end(JSON.stringify({ error: "protocol refused" })); }
    await assert.rejects(pending, refusedHere);
    assert.equal(readStatus().refused, undefined, "the refusal of the claim sent for the first runner is not recorded for the runner approved since");

    // Control: a refusal of a claim the current runner sends is recorded.
    await assert.rejects(helper.claimOnce(cfg, undefined, false, "claim-409-0002"), refusedHere);
    assert.ok(readStatus().refused, "a refusal to the current runner is recorded");
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise<void>((r) => server.close(() => r()));
  }
});

sandboxed("a raised reserve that a new approval lands on during the recheck: the lease is kept for no runner, and the new runner is given none", async () => {
  // The claim's reply raises the reserve, so the runner checks its readiness again (a status report to the server). An approval that
  // lands during that check makes the lease the first runner's: the helper drops its record and returns a hold, and the new runner
  // is given nothing from it.
  const dir = mkdtempSync(join(SCRATCH, "claim-raised-"));
  const claims: string[] = [];
  let claimed = false;
  let approved = false;
  const reserve = { fiveHour: 20, weekly: 20 };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/remote/status") {
        // The first report is the pre-claim check; the recheck after the raised reply is the one the approval lands on.
        if (claimed && !approved) { approved = true; helper.approve({ server: base, credential: "acrun_second", label: "second", runner: true }); }
        res.end(JSON.stringify({ ok: true, reserve }));
      } else if (req.url === "/api/remote/claim") {
        claims.push(body);
        claimed = true;
        res.end(JSON.stringify({ lease: { id: 58, secret: "s58", title: "job 58", requiredHelper: "1.0.0" }, reserve: { fiveHour: 50, weekly: 50 } }));
      } else if (req.url === "/api/remote/release") res.end("{}");
      else { res.statusCode = 404; res.end("{}"); }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bin = join(dir, "claude");
  writeFileSync(bin, "#!/bin/sh\necho '2.1.323 (Claude Code)'\n");
  chmodSync(bin, 0o755);
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  process.env.HOME = join(dir, "home");
  mkdirSync(process.env.HOME, { recursive: true });
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  const cfg = { claudeBin: bin, claudeToken: "test-token", server: base, agentToken: "acrun_first" } as never;
  try {
    mkdirSync(join(dir, "cache", "autocraft-runner"), { recursive: true });
    helper.approve({ server: base, credential: "acrun_first", label: "first", runner: true });
    const window = (kind: string) => ({ kind, usedPercent: 0, resetsAt: null });
    const own = [...new Set(Object.values(helper.tierPlan(helper.claudeAdapter, {}, {}).models))];
    writeFileSync(join(dir, "cache", "autocraft-runner", "usage.json"), JSON.stringify({ harness: "claude", models: own, reading: { at: Date.now(), windows: [window("five_hour"), window("weekly")] } }));
    const out = await helper.claimOnce(cfg, undefined, false, "claim-raised-0001");
    assert.equal(claims.length, 1, "the claim went out with the first runner's login");
    assert.equal(approved, true, "positive control: the approval landed during the recheck after the raised reply");
    assert.ok("held" in out, "the lease of the runner the claim was sent for is not handed to the runner approved since");
    assert.equal(existsSync(join(dir, "config", "autocraft-runner", "leases", "58.json")), false, "no lease file is kept for the first runner");
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("the macOS sandbox profile is built for the home's real path, which a fixture HOME must have", () => {
  const home = mkdtempSync(join(SCRATCH, "mac-home-"));
  const profile = helper.macProfile({ deny: helper.macDenied(realpathSync(home)) }) as string;
  for (const secret of [".ssh", ".aws", "Library/Keychains", ".codex"]) assert.ok(profile.includes(`${realpathSync(home)}/${secret}`), secret);
});

sandboxed("a claim whose reply carries the server's pins records them with the lease, whatever models this claim sent", async () => {
  // The server's reply (a repeat the client no longer remembers, or a reply it kept) leases the call with opus. This claim sent the
  // owner's moved model for top, so the lease must keep opus, not the model the claim sent.
  const dir = mkdtempSync(join(SCRATCH, "lease-pins-"));
  const claims: string[] = [];
  let served: Record<string, unknown> = { top: "claude-opus-5-5" };
  const reserve = { fiveHour: 0, weekly: 0 };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/remote/status") res.end(JSON.stringify({ ok: true, reserve, tiers: served }));
      else if (req.url === "/api/remote/claim") {
        claims.push(body);
        res.end(JSON.stringify({ lease: { id: 55, secret: "s55", title: "job 55", requiredHelper: "1.0.0", pins: { top: "opus" } }, reserve, tiers: served }));
      } else { res.statusCode = 404; res.end("{}"); }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bin = join(dir, "claude");
  writeFileSync(bin, "#!/bin/sh\necho '2.1.323 (Claude Code)'\n");
  chmodSync(bin, 0o755);
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  process.env.HOME = join(dir, "home");
  mkdirSync(process.env.HOME, { recursive: true });
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  const cfg = { claudeBin: bin, claudeToken: "test-token", server: base, agentToken: "acrun_test" } as never;
  try {
    // The owner's tiers are already stored (the runner applies them from its status), and a fresh usage reading is cached, so no provider call.
    mkdirSync(join(dir, "cache", "autocraft-runner"), { recursive: true });
    writeFileSync(join(dir, "cache", "autocraft-runner", "status.json"), JSON.stringify({ serverTiers: served }));
    const models = helper.tierPlan(helper.claudeAdapter, {}, served as never).models;
    const window = (kind: string) => ({ kind, usedPercent: 0, resetsAt: null });
    writeFileSync(join(dir, "cache", "autocraft-runner", "usage.json"), JSON.stringify({ harness: "claude", models: [...new Set(Object.values(models))], reading: { at: Date.now(), windows: [window("five_hour"), window("weekly")] } }));
    const r = await helper.claimOnce(cfg, undefined, false, "lease-pins-0001");
    assert.ok("lease" in r && r.lease, "the claim takes the server's lease");
    assert.equal(JSON.parse(claims[0]!).tiers.top, "claude-opus-5-5", "the claim sent the owner's moved model");
    const rec = JSON.parse(readFileSync(join(dir, "config", "autocraft-runner", "leases", "55.json"), "utf8")) as { pins: Record<string, string> };
    assert.deepEqual(rec.pins, { top: "opus" }, "the lease keeps the pins the server leased it with");
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise<void>((r) => server.close(() => r()));
  }
});
