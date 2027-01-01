// A Task Runner with a Claude API key: its login, which credential a call gets, the spending limits with their record, and
// what the provider's answers do. No real key and no request to the provider: the harness is a shell script.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import * as helper from "../worker/autocraft.mjs";
import type * as H from "../worker/autocraft.mjs";

const WORKER = resolve(import.meta.dirname, "../worker/autocraft.mjs");
const KEY = "sk-ant-api03-not-a-real-key-0123456789", OTHER_KEY = "sk-ant-api03-another-made-up-key-987654", TOKEN = "sk-ant-oat01-not-a-real-token-0123456789", USERS_KEY = "sk-ant-api03-the-users-own-key-5555555";
const DAY = 24 * 3600_000;
const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);

type Dirs = { dir: string; config: string; cache: string; env: NodeJS.ProcessEnv; read: (file: string) => any; write: (file: string, data: unknown) => void };

/** A config and cache directory of the test's own, also for the functions this process calls, and a `claude` that prints `version`. */
function runner(t: TestContext, config: object = {}, version = "2.1.400"): Dirs {
  const dir = mkdtempSync(join(tmpdir(), "runner-key-")), names = ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "ANTHROPIC_API_KEY"] as const;
  const saved = names.map((k) => process.env[k]);
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/bin/sh\necho "${version} (Claude Code)"\n`);
  chmodSync(bin, 0o755);
  Object.assign(process.env, { XDG_CONFIG_HOME: join(dir, "config"), XDG_CACHE_HOME: join(dir, "cache"), ANTHROPIC_API_KEY: USERS_KEY });
  t.after(() => {
    names.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
    rmSync(dir, { recursive: true, force: true });
  });
  const c = join(dir, "config/autocraft-runner"), cache = join(dir, "cache/autocraft-runner");
  mkdirSync(c, { recursive: true }); mkdirSync(cache, { recursive: true });
  const write = (file: string, data: unknown) => writeFileSync(join(c, file), JSON.stringify(data), { mode: 0o600 });
  write("config.json", { claudeBin: bin, ...config });
  return { dir, config: c, cache, write, env: { ...process.env }, read: (file) => JSON.parse(readFileSync(join(c, file), "utf8")) };
}
const cli = (d: Dirs, args: string[], input = "") => {
  const r = spawnSync(process.execPath, [WORKER, ...args], { env: d.env, input, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
/** The record with `today` dollars spent today and the given running calls. */
const ledger = (days: Record<string, number>, running: H.SpendLedger["running"] = {}): H.SpendLedger => ({ days, running });
const TIERS: H.Tier[] = ["top", "mid", "small"];

test("a key is stored from stdin in the private config and never shown; a wrong kind of credential names the right command", (t) => {
  const d = runner(t);
  const r = cli(d, ["harness", "claude", "--api-key", "--day-limit", "20"], `${KEY}\n`);
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes(KEY));
  assert.deepEqual([d.read("config.json").claudeApiKey, d.read("config.json").claudeSpend], [KEY, { day: 20 }]);
  assert.equal(statSync(join(d.config, "config.json")).mode & 0o777, 0o600);
  const before = readFileSync(join(d.config, "config.json"), "utf8");
  for (const [args, input, names] of [
    [["--api-key"], TOKEN, /`autocraft harness claude`/],
    [["--api-key"], "sk-ant-admin01-made-up-0000000000", /Admin API key.*harness claude --api-key/],
    [[], KEY, /`autocraft harness claude --api-key`/],
    [[], "sk-ant-admin01-made-up-0000000000", /Admin API key.*harness claude --api-key/],
    [["--api-key", KEY], "", /stdin.*harness claude --api-key/],
  ] as const) {
    const bad = cli(d, ["harness", "claude", ...args], input);
    assert.notEqual(bad.code, 0);
    assert.match(bad.out, names);
    assert.ok(!bad.out.includes("made-up") && !bad.out.includes(KEY) && !bad.out.includes(TOKEN), bad.out);
  }
  assert.equal(readFileSync(join(d.config, "config.json"), "utf8"), before, "a refused credential changes nothing");
});

test("changing between key and subscription leaves nothing of the old login behind, and the money spent stays counted", (t) => {
  const d = runner(t, { claudeApiKey: KEY, claudeSpend: { day: 20 } });
  const hour = Date.now() + 3600_000;
  d.write("control.json", { pause: { until: null, at: 1 }, park: { until: hour, at: 1, reason: "no credits" } });
  d.write("claude-key-refused.json", { credential: helper.credentialHash(KEY), at: Date.now() });
  d.write("spend.json", ledger({ [utcDay(Date.now())]: 3 }));
  assert.equal(cli(d, ["harness", "claude"], TOKEN).code, 0);
  const sub = d.read("config.json");
  assert.deepEqual([sub.claudeToken, sub.claudeApiKey, sub.claudeSpend], [TOKEN, undefined, undefined]);
  assert.deepEqual(Object.keys(d.read("control.json")), ["pause"], "the provider's hold goes, the user's pause stays");
  assert.ok(!existsSync(join(d.config, "claude-key-refused.json")));
  // Plan usage of the subscription must not show beside the key.
  writeFileSync(join(d.cache, "usage.json"), "{}");
  writeFileSync(join(d.cache, "status.json"), JSON.stringify({ usage: { fiveHour: null, weekly: null, at: new Date().toISOString() }, sent: {}, sentKey: "x", sentAt: 1 }));
  assert.equal(cli(d, ["harness", "claude", "--api-key", "--month-limit", "50"], OTHER_KEY).code, 0);
  const key = d.read("config.json");
  assert.deepEqual([key.claudeToken, key.claudeApiKey], [undefined, OTHER_KEY]);
  assert.ok(!existsSync(join(d.cache, "usage.json")));
  const status = JSON.parse(readFileSync(join(d.cache, "status.json"), "utf8"));
  assert.deepEqual([status.usage, status.sent], [undefined, undefined]);
  assert.equal(d.read("spend.json").days[utcDay(Date.now())], 3);
});

test("a call gets exactly one credential, whatever the user's environment holds, and only a call with a key a budget", (t) => {
  runner(t);
  const bundle = { callId: 1, promptId: "p", promptVersion: "1", tier: "small", effort: "low", timeoutSeconds: 60, maxTurns: 1, stdin: "hi", system: null, mounts: [], mcpServers: [], keepSession: false,
    hints: { claude: { args: ["-p", "--model", "haiku", "--max-budget-usd", "99"] } } } as H.TaskBundle;
  for (const mac of [undefined, { root: "/slot", profile: "/p.sb", install: { argv: ["/claude"] } }]) {
    const command = (cfg: H.Config, budgetUsd?: number) => {
      const login = helper.claudeAdapter.tokenFor!(cfg, 60);
      assert.ok("token" in login);
      return helper.claudeAdapter.command({ bundle, model: "haiku", bin: "/claude", ...login, ...(budgetUsd !== undefined && { budgetUsd }), mounts: [], taskDir: tmpdir(), mcpFile: "", lease: { server: "", secret: "" }, ...(mac && { mac }) });
    };
    const key = command({ claudeApiKey: KEY }, 0.5), sub = command({ claudeToken: TOKEN });
    assert.deepEqual([key.env.ANTHROPIC_API_KEY, key.env.CLAUDE_CODE_OAUTH_TOKEN], [KEY, undefined]);
    assert.deepEqual([sub.env.ANTHROPIC_API_KEY, sub.env.CLAUDE_CODE_OAUTH_TOKEN], [undefined, TOKEN]);
    assert.ok(!key.args.some((a) => a.includes(KEY)));
    assert.deepEqual(key.args.filter((_, i) => key.args[i - 1] === "--max-budget-usd"), ["0.50"]);
  }
});

test("the limits hold until the next UTC day or month, also over a year's end, and a running call's cap is not spent twice", () => {
  const now = Date.parse("2026-12-31T22:00:00Z");
  const at = (l: H.SpendLedger, limits: H.SpendLimits) => helper.spendState(l, limits, TIERS, now);
  const day = at(ledger({ "2026-12-31": 20 }), { day: 20, month: 500 }).verdict;
  assert.ok(!day.ok && day.until === Date.parse("2027-01-01T00:00:00Z") && /daily spending limit of \$20/.test(day.reason));
  const month = at(ledger({ "2026-12-02": 400, "2026-12-31": 100 }), { day: 200, month: 500 }).verdict;
  assert.ok(!month.ok && month.until === Date.parse("2027-01-01T00:00:00Z") && /monthly/.test(month.reason) && !/daily/.test(month.reason));
  const june = helper.spendState(ledger({ "2026-06-03": 50, "2026-05-31": 900 }), { month: 50 }, TIERS, Date.parse("2026-06-10T12:00:00Z")).verdict;
  assert.ok(!june.ok && june.until === Date.parse("2026-07-01T00:00:00Z"));
  // Running calls leave room for the small tier only, then for none: the runner is then busy with its own calls, not held.
  const entry = (cap: number) => ({ cap, pid: 1, at: now, ends: now + DAY, started: true });
  const busy = at(ledger({}, { a: entry(19.5) }), { day: 20 });
  assert.deepEqual([busy.offer, busy.tiers, busy.verdict.ok, busy.full], [["small"], TIERS, true, null]);
  const full = at(ledger({}, { a: entry(10), b: entry(10) }), { day: 20 });
  assert.ok(full.verdict.ok && full.offer.length === 0 && full.full !== null);
  assert.equal(at(ledger({ "2026-12-31": 20 }), { day: 20 }).full, null, "a used-up limit is a hold, not a full runner");
});

test("calls of several processes together never set aside more than the limit, and the count survives them", async (t) => {
  const d = runner(t, { claudeApiKey: KEY, claudeSpend: { day: 25 } });
  // Each process sets money aside for 2 top calls at once, settles the first at $1 and dies with the second started.
  const script = `const h = await import(${JSON.stringify(WORKER)});
    const got = (await Promise.all([h.reserveSpend("top"), h.reserveSpend("top")])).filter((b) => "cap" in b);
    for (const b of got) { await b.start(60000); b.spawned(); }
    process.stdout.write(JSON.stringify(got.map((b) => b.cap)) + "\\n");
    process.stdin.once("data", () => process.exit(0));`;
  const children = [1, 2, 3].map(() => spawn(process.execPath, ["--input-type=module", "-e", script], { env: d.env, stdio: ["pipe", "pipe", "inherit"] }));
  const caps = (await Promise.all(children.map((c) => new Promise<number[]>((done) => c.stdout.once("data", (x) => done(JSON.parse(String(x)))))))).flat();
  assert.equal(caps.reduce((a, b) => a + b, 0), 25, "the last call gets what is left as its cap");
  assert.ok("held" in await helper.reserveSpend("small"), "nothing is left while they run");
  await Promise.all(children.map((c) => new Promise((done) => { c.once("exit", done); c.stdin.write("x"); })));
  // The started runs of dead processes count at their caps.
  assert.ok("held" in await helper.reserveSpend("small"));
  d.write("config.json", { claudeApiKey: KEY, claudeSpend: { day: 40 } });
  const one = await helper.reserveSpend("small"), other = await helper.reserveSpend("small"), dropped = await helper.reserveSpend("small");
  assert.ok("cap" in one && "cap" in other && "cap" in dropped);
  await Promise.all([one, other].map((b) => b.start(1000)));
  one.spawned(); other.spawned();
  await Promise.all([one.settle(0.25), other.settle(null), dropped.drop()]);
  const l = d.read("spend.json") as H.SpendLedger;
  assert.deepEqual([l.days[utcDay(Date.now())], l.running], [25 + 0.25 + 1, {}], "a known cost counts as it is, an unknown one at its cap, a call that never ran not at all");
});

test("a dead process's call that had not started counts nothing, and a damaged record holds instead of starting at zero", async (t) => {
  const now = Date.now();
  const gone = helper.sweepSpend(ledger({ "2020-01-01": 5 }, { a: { cap: 10, pid: 1, at: now, ends: now }, b: { cap: 5, pid: 1, at: now - DAY, ends: now, started: true } }), now, () => false);
  assert.deepEqual(gone, ledger({ [utcDay(now - DAY)]: 5 }));
  const d = runner(t, { claudeApiKey: KEY, claudeSpend: { day: 25 } });
  writeFileSync(join(d.config, "spend.json"), "{\"days\":");
  assert.ok("held" in await helper.reserveSpend("small"));
  assert.match(cli(d, ["runner", "spend-limit"]).out, /not known/);
  assert.equal(readFileSync(join(d.config, "spend.json"), "utf8"), "{\"days\":", "the damaged record is left for the user");
});

test("a run's cost is never taken as zero when Claude Code did not report it", () => {
  const ran = { spawned: true, laterTurn: false, stdout: "{}" }, prompt = { chars: 3000, streams: true };
  const usage = { inputTokens: 100, outputTokens: 5 };
  assert.equal(helper.runCost(ran, { costUsd: 0.4, usage }, prompt), 0.4);
  assert.equal(helper.runCost(ran, { costUsd: 0, usage: undefined }, prompt), 0, "a run the provider refused before any token");
  for (const [r, reply] of [[ran, { usage }], [ran, { usage: undefined }], [ran, { costUsd: 0, usage }], [{ ...ran, laterTurn: true }, { costUsd: 0.4, usage }]] as const) assert.equal(helper.runCost(r, reply, prompt), null);
  // Stopped before its first message: the prompt may have been sent, so it costs something, but far less than a whole call.
  const early = helper.runCost({ ...ran, mcpDown: ["work"] }, { usage: undefined }, prompt)!;
  assert.ok(early > 0 && early < helper.CALL_CAP_USD.top / 4);
  assert.equal(helper.runCost({ ...ran, spawned: false }, { usage: undefined }, prompt), 0);
});

// What `claude -p --output-format stream-json` prints when the provider refuses, as its public documentation describes it.
const init = { type: "system", subtype: "init", session_id: "s1", model: "claude-opus-4-5", mcp_servers: [] };
const refusedRun = (error: string, text: string) => [init,
  { type: "assistant", session_id: "s1", error, message: { id: "m1", content: [{ type: "text", text }], usage: { input_tokens: 0, output_tokens: 0 } } },
  { type: "result", subtype: "success", is_error: true, result: text, session_id: "s1", total_cost_usd: 0, num_turns: 1 }];
const capped = (cost: number) => [init, { type: "result", subtype: "error_max_budget_usd", is_error: true, session_id: "s1", total_cost_usd: cost, num_turns: 9 }];
const replyOf = (events: object[]) => helper.parseClaudeOutput(events.map((e) => helper.claudeCompact(JSON.stringify(e))).filter((l) => l !== null).join("\n"), "opus");

test("each answer of the provider is told apart, by the error Claude Code names or by its text, and an ordinary failure is none", () => {
  const now = Date.parse("2026-11-20T12:00:00Z");
  const kind = (events: object[]) => helper.keyFailure(replyOf(events), "", now)?.kind;
  assert.equal(kind(capped(10)), "cap");
  assert.equal(kind(refusedRun("billing_error", "Your account cannot be billed")), "credits");
  assert.equal(kind(refusedRun("unknown", "Credit balance is too low")), "credits");
  assert.equal(kind(refusedRun("authentication_failed", "Invalid API key · Fix external API key")), "refused-key");
  assert.equal(kind(refusedRun("unknown", 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}')), "refused-key");
  assert.equal(kind(refusedRun("rate_limit", "API Error: Request rejected (429)")), "rate-limit");
  assert.equal(kind(refusedRun("server_error", "API Error: 529 Overloaded")), "overload");
  assert.equal(kind(refusedRun("model_not_found", "There's an issue with the selected model (opus).")), "model");
  assert.deepEqual(helper.keyFailure(replyOf(refusedRun("invalid_request", "You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.")), "", now), { kind: "provider-limit", until: Date.parse("2026-12-01T00:00:00Z") });
  assert.equal(kind(refusedRun("server_error", "API Error: 500 Internal server error")), undefined);
  assert.equal(kind([init, { type: "result", subtype: "error_max_turns", is_error: true, session_id: "s1", total_cost_usd: 1 }]), undefined);
  assert.equal(kind([init, { type: "result", subtype: "success", is_error: false, result: "Credit balance is too low", session_id: "s1", total_cost_usd: 1 }]), undefined, "a model's own words are no provider answer");
});

test("a model the key's account may not use leaves its tier without calls for a while, for that key only", (t) => {
  const d = runner(t);
  const refuse = (at: number) => d.write("claude-models-refused.json", { credential: helper.credentialHash(KEY), models: { opus: at } });
  const tiers = (cfg: H.Config) => Object.keys(helper.claudeAdapter.models(cfg));
  refuse(Date.now());
  assert.deepEqual(tiers({ claudeApiKey: KEY }), ["mid", "small"]);
  assert.match(helper.claudeAdapter.missingModels!({ claudeApiKey: KEY }).top ?? "", /opus/);
  for (const other of [{ claudeApiKey: OTHER_KEY }, { claudeToken: TOKEN }]) assert.deepEqual(tiers(other), TIERS);
  refuse(Date.now() - 3 * DAY);
  assert.deepEqual(tiers({ claudeApiKey: KEY }), TIERS);
});

/** An adapter whose harness prints `events` without a sandbox. */
const printing = (dir: string, events: object[]): typeof helper.claudeAdapter => {
  const file = join(dir, "events.jsonl");
  writeFileSync(file, events.map((e) => `${JSON.stringify(e)}\n`).join(""));
  return { ...helper.claudeAdapter, command: (task) => ({ cmd: "/bin/sh", args: ["-c", `cat > /dev/null; cat "$1"`, "sh", file], env: { ...helper.claudeAdapter.command(task).env } }) };
};
const tryBundle = { callId: 0, promptId: "p", promptVersion: "1", tier: "top", effort: "low", timeoutSeconds: 60, maxTurns: 3, stdin: "hi", system: null, mounts: [], mcpServers: [], keepSession: false,
  hints: { claude: { args: ["-p", "--model", "opus", "--output-format", "stream-json"] } } } as H.TaskBundle;

test("a run sets its cap aside while it runs, counts its cost when it ends, and does not start past the limit", async (t) => {
  const d = runner(t, { claudeApiKey: KEY, claudeSpend: { day: 12 } });
  const run = (events: object[]) => helper.execute(tryBundle, { adapter: printing(d.dir, events), bin: "/claude", token: KEY, apiKey: true, model: "opus", taskDir: d.dir, lease: null, root: "" });
  const first = await run([init, { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s1", total_cost_usd: 1.5, usage: { input_tokens: 9, output_tokens: 9 } }]);
  assert.ok("r" in first && first.reply.ok && first.capUsd === helper.CALL_CAP_USD.top);
  assert.deepEqual([d.read("spend.json").days[utcDay(Date.now())], d.read("spend.json").running], [1.5, {}]);
  // No result line: the cost is not known.
  await run([init, { type: "assistant", message: { id: "m", usage: { input_tokens: 5, output_tokens: 1 }, content: [] } }]);
  assert.equal(d.read("spend.json").days[utcDay(Date.now())], 11.5);
  const last = await run([init]);
  assert.ok("giveBack" in last && last.noStrike === true);
  assert.ok(!/\$/.test(last.giveBack), "the reason on the call names no amount");
  // A record that cannot be used is the runner's own fault: it counts, so the runner waits longer after each such call.
  writeFileSync(join(d.config, "spend.json"), "broken");
  const broken = await run([init]);
  assert.ok("giveBack" in broken && !broken.noStrike);
});

test("a call at its tier's whole cap holds the runner and tells the server so; one at a cap that other running calls lowered does neither", (t) => {
  const d = runner(t, { claudeApiKey: KEY, claudeSpend: { day: 50 } });
  const run = (capUsd: number) => ({ key: KEY, tier: "top" as const, model: "opus", capUsd });
  const park = () => (existsSync(join(d.config, "control.json")) ? d.read("control.json").park : undefined);
  const lowered = helper.noteKeyFailure({ kind: "cap" }, run(helper.CALL_CAP_USD.top / 2));
  assert.deepEqual([lowered.cap, park()], [undefined, undefined]);
  const whole = helper.noteKeyFailure({ kind: "cap" }, run(helper.CALL_CAP_USD.top));
  assert.deepEqual([whole.cap, park()?.cap], [true, true]);
  for (const r of [lowered, whole]) assert.ok(!/\$/.test(r.reason), "the reason on the call names no amount");
});

test("status and doctor say that the runner uses an API key, with its spend and without the key", (t) => {
  const d = runner(t, { claudeApiKey: KEY, claudeSpend: { day: 20 } });
  d.write("spend.json", ledger({ [utcDay(Date.now())]: 3.2 }));
  const status = cli(d, ["runner", "status"]).out, doctor = cli(d, ["doctor"]).out;
  assert.match(status, /API key[\s\S]*\$3\.20 today of \$20\.00[\s\S]*estimate/);
  assert.ok(!/reserve kept free/.test(status));
  for (const out of [status, doctor]) assert.ok(!out.includes(KEY) && !out.includes(KEY.slice(-10)));
});

test("a limit is set and removed, and never the last one; a subscription login has none", (t) => {
  const d = runner(t, { claudeApiKey: KEY });
  assert.equal(cli(d, ["runner", "spend-limit", "--day", "20", "--month", "100.50"]).code, 0);
  assert.deepEqual(d.read("config.json").claudeSpend, { day: 20, month: 100.5 });
  d.write("control.json", { park: { until: Date.now() + DAY, at: 1, reason: "a call reached its cap", cap: true } });
  assert.equal(cli(d, ["runner", "spend-limit", "--day", "none"]).code, 0);
  assert.deepEqual([d.read("config.json").claudeSpend, d.read("control.json")], [{ month: 100.5 }, {}]);
  for (const args of [["--month", "none"], ["--day", "0"], ["--day", "lots"], ["--day"]]) assert.notEqual(cli(d, ["runner", "spend-limit", ...args]).code, 0, args.join(" "));
  assert.deepEqual(d.read("config.json").claudeSpend, { month: 100.5 });
  d.write("config.json", { claudeToken: TOKEN });
  assert.match(cli(d, ["runner", "spend-limit", "--day", "5"]).out, /uses none/);
});

// The whole way through `run`: a server that leases one call, and bubblewrap around a script that stands in for claude.
const bwrapOk = existsSync(helper.BWRAP) && spawnSync(helper.BWRAP, ["--unshare-all", "--share-net", "--ro-bind", "/usr", "/usr", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/bin", "/bin", "/usr/bin/true"]).status === 0;

async function world(t: TestContext, d: Dirs, events: object[]) {
  const bodies: { path: string; body: any }[] = [], raw: string[] = [];
  let lease = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c)).on("end", () => {
      const text = Buffer.concat(chunks).toString(), path = (req.url ?? "").split("/").pop()!;
      const body = text ? JSON.parse(text) : null;
      raw.push(JSON.stringify(req.headers), text);
      if (body?.encoding) raw.push(gunzipSync(Buffer.from(body.body, "base64")).toString());
      if (path === "transcript") raw.push(gunzipSync(Buffer.from(body.transcript, "base64")).toString());
      bodies.push({ path, body });
      const reply = path === "claim" ? { lease: { id: ++lease, secret: `lease-secret-${lease}`, title: "a call", requiredHelper: "1.0.0" }, reserve: { fiveHour: 20, weekly: 20 }, maxCalls: 1 }
        : path === "bundle" ? { ...tryBundle, callId: lease, transcriptAfter: true }
        : path === "submit" ? { accepted: true } : { ok: true, reserve: { fiveHour: 20, weekly: 20 } };
      res.setHeader("content-type", "application/json").end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bin = join(d.dir, "claude");
  // The script prints the credential it was given too, as a model that read its environment might.
  const leak = { type: "assistant", session_id: "s1", message: { id: "m0", content: [{ type: "text", text: "@KEY@ @TOKEN@" }] } };
  writeFileSync(bin, `#!/bin/sh\n[ "$1" = --version ] && { echo "2.1.400 (Claude Code)"; exit 0; }\ncat > /dev/null\nsed -e "s/@KEY@/key:$ANTHROPIC_API_KEY/" -e "s/@TOKEN@/token:$CLAUDE_CODE_OAUTH_TOKEN/" <<'EOF'\n${[leak, ...events].map((e) => JSON.stringify(e)).join("\n")}\nEOF\n`);
  d.write("config.json", { ...d.read("config.json"), claudeBin: bin, server: url });
  d.write("credentials.json", { server: url, credential: "acrun_made_up_credential", state: "approved" });
  const run = () => new Promise<string>((done) => {
    const p = spawn(process.execPath, [WORKER, "run"], { env: d.env });
    let out = "";
    p.stdout.on("data", (x) => { out += x; }); p.stderr.on("data", (x) => { out += x; });
    p.on("close", () => done(out));
  });
  return { bodies, raw, run, of: (path: string) => bodies.filter((b) => b.path === path).map((b) => b.body) };
}

const states: { name: string; events: object[]; readiness: string; says: RegExp; until: (now: number, until: number) => boolean; cap?: true }[] = [
  { name: "a call that ends at its cap", events: capped(10), readiness: "quota-held", says: /\$10\.00.*daily limit \$50\.00/, until: (now, u) => u === Date.parse(`${utcDay(now + DAY)}T00:00:00Z`), cap: true },
  { name: "used-up credits", events: refusedRun("billing_error", "Credit balance is too low"), readiness: "quota-held", says: /no credits left/, until: (now, u) => u > now + 30 * 60_000 && u < now + DAY },
  { name: "a 429", events: refusedRun("rate_limit", "API Error: Request rejected (429)"), readiness: "quota-held", says: /request rate/, until: (now, u) => u > now && u < now + 10 * 60_000 },
  { name: "a refused key", events: refusedRun("authentication_failed", "Invalid API key"), readiness: "harness-missing", says: /autocraft harness claude --api-key/, until: () => false },
];
for (const s of states) test(`${s.name} gives the call back and holds the runner; no request, log or file but the config holds the key`, { skip: !bwrapOk && "bwrap unavailable" }, async (t) => {
  const d = runner(t, { claudeApiKey: KEY, claudeSpend: { day: 50 } });
  const w = await world(t, d, s.events);
  const now = Date.now(), log = await w.run();
  assert.deepEqual([w.of("release").length, w.of("submit").length], [1, 0], log);
  assert.equal(w.of("release")[0].cap, s.cap, "only an end at the tier's whole cap tells the server so");
  const status = w.of("status").at(-1)!;
  assert.equal(status.readiness, s.readiness);
  assert.match(status.reason, s.says);
  assert.equal(status.until !== undefined && s.until(now, Date.parse(status.until)), s.readiness === "quota-held");
  assert.deepEqual([status.usage, status.spend.day.limitUsd], [undefined, 50]);
  const runs = join(d.cache, "runs");
  assert.equal(JSON.parse(readFileSync(join(runs, readdirSync(runs).find((f) => f.endsWith(".json"))!), "utf8")).noStrike, true);
  const again = await w.run();
  assert.match(again, /not claiming/);
  assert.equal(w.of("claim").length, 1);
  for (const text of [log, again, ...w.raw]) assert.ok(!text.includes(KEY));
});

test("a call whose cap other running calls lowered goes back without a hold, and the runner is then ready with no free slot until they end", { skip: !bwrapOk && "bwrap unavailable" }, async (t) => {
  const d = runner(t, { claudeApiKey: KEY, claudeSpend: { day: 20 } });
  // A call of another live process holds $12 of the day's $20: this one starts with a lower cap than its tier's.
  d.write("spend.json", ledger({}, { other: { cap: 12, pid: process.pid, at: Date.now(), ends: Date.now() + DAY, started: true } }));
  const w = await world(t, d, capped(8));
  const log = await w.run();
  assert.deepEqual([w.of("release").length, w.of("release")[0]?.cap], [1, undefined], log);
  assert.ok(!existsSync(join(d.config, "control.json")) || !d.read("control.json").park, "nothing holds the runner");
  const status = w.of("status").at(-1)!;
  assert.equal(status.readiness, "ready", "busy with its own calls, not held");
  assert.ok(status.slots <= status.busy, "and with no free slot, so the server finds it full");
  assert.match(await w.run(), /no free slot/);
  assert.equal(w.of("claim").length, 1);
});

test("an answered call reports its transcript without the key it ran with, and the user's own key never reaches it", { skip: !bwrapOk && "bwrap unavailable" }, async (t) => {
  const answered = [init, { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s1", total_cost_usd: 0.5, usage: { input_tokens: 9, output_tokens: 9 } }];
  const d = runner(t, { claudeApiKey: KEY, claudeSpend: { day: 50 } });
  const w = await world(t, d, answered);
  await w.run();
  assert.equal(w.of("submit")[0]?.ok, true);
  const said = w.raw.find((x) => x.includes("key:"));
  assert.ok(said?.includes("key:[redacted] token:\""), "the run had the key and no token");
  for (const text of w.raw) assert.ok(!text.includes(KEY) && !text.includes(USERS_KEY));
});
