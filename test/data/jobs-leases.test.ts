import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { claimJob, claimReady, clearLeases, expiredHolds, loadHeldLeaseKeys, loadJobs, markResumed, releaseJobHold, releaseLeases, renewJobHolds, serverNowIso, takeLeases, type ClaimRules, type ReadyJob } from "../../src/data/jobs/index.ts";
import { queryDb } from "../../src/db/query-db.ts";
import { expectFlat } from "../helpers/query-count.ts";
import { both, flat, seedJobs } from "./jobs-fixture.ts";

both("takeLeases takes free keys, keys of the same job and keys of jobs that are not running, and leaves a running job's keys", async (db) => {
  const [a, b, ended] = await seedJobs(db, [{ state: "running" }, { state: "running" }, { state: "done" }]);
  assert.deepEqual([...await takeLeases(db, ["k1", "k2", "k2"], { id: ended!, step: "review" })].sort(), ["k1", "k2"]);
  assert.deepEqual([...await takeLeases(db, ["k1", "k3"], { id: a!, step: "review" })].sort(), ["k1", "k3"], "a key of an ended job is free");
  assert.deepEqual([...await takeLeases(db, ["k1", "k3", "k4"], { id: b!, step: "verify" })], ["k4"], "keys of a running job are not taken");
  assert.deepEqual([...await takeLeases(db, ["k1"], { id: a!, step: "review" })], ["k1"], "the holder takes its own key again");
  assert.deepEqual([...await loadHeldLeaseKeys(db)].sort(), ["k1", "k3", "k4"]);
  assert.equal(await releaseLeases(db, { keys: ["k1"], jobId: b! }), 0, "only the holder releases a key");
  assert.equal(await releaseLeases(db, { keys: ["k1"], jobId: a! }), 1);
  assert.equal(await releaseLeases(db, { jobIds: [b!] }), 1);
  assert.equal(await clearLeases(db), 2);
  return null;
});

test("taking leases is one statement for 2 or 12 keys", async () => {
  await expectFlat(flat(async (db, size) => {
    const [id] = await seedJobs(db, [{ state: "running" }]);
    return async () => { assert.equal((await takeLeases(db, Array.from({ length: size }, (_, i) => `k${i}`), { id: id!, step: "review" })).size, size); };
  }), 2, 12);
});

both("a claim takes the job's lease under a new claim number; once another process claims the job, the old holder's renewal finds it lost", async (db) => {
  const [id] = await seedJobs(db, [{ step: "review", repo: "app" }]);
  const rules = { step: "review", repo: "app", number: null, cap: null, mutexSteps: [], logPath: "/tmp/x.log" };
  const first = await claimJob(db, { ...rules, id: id!, holder: "pod-a:1" });
  assert.notEqual(first, null);
  const held = (await loadJobs(db, [id!])).get(id!)!;
  assert.equal(held.held_by, "pod-a:1");
  assert.ok(held.held_until! > await serverNowIso(db), "the claim's lease runs ahead of the server's clock");
  const q = queryDb(db);
  const past = new Date(Date.now() - 1000).toISOString();
  await q.run(q.k.updateTable("jobs").set({ held_until: past }).where("id", "=", id!));
  assert.deepEqual(await renewJobHolds(db, "pod-a:1", [{ id: id!, epoch: first! }]), [], "the holder renews its own lease");
  const renewed = (await loadJobs(db, [id!])).get(id!)!.held_until!;
  assert.ok(renewed > past && renewed > await serverNowIso(db), "the renewal moved the lease's end later, ahead of the server's clock");
  assert.deepEqual(await renewJobHolds(db, "pod-b:1", [{ id: id!, epoch: first! }]), [id], "another process renews nothing");
  // The holder gives the job up at its stop; another process claims it.
  assert.equal((await markResumed(db, [{ id: id!, kind: "handover" }])).length, 1);
  const handed = (await loadJobs(db, [id!])).get(id!)!;
  assert.deepEqual([handed.state, handed.held_by, handed.held_until, Number(handed.crash_resumes)], ["queued", null, null, 0], "a handover gives the lease up and is no crash");
  const second = await claimJob(db, { ...rules, id: id!, holder: "pod-b:1" });
  assert.ok(second !== null && second > first!, "the next claim raises the claim number");
  assert.deepEqual(await renewJobHolds(db, "pod-a:1", [{ id: id!, epoch: first! }]), [id], "the first holder's lease is lost");
  assert.equal(await releaseJobHold(db, "pod-a:1", { id: id!, epoch: first! }), false, "nor can it give the lease up");
  assert.deepEqual(await renewJobHolds(db, "pod-b:1", [{ id: id!, epoch: second! }]), []);
  assert.equal(await releaseJobHold(db, "pod-b:1", { id: id!, epoch: second! }), true);
  return null;
});

both("expiredHolds finds running jobs whose lease ran out, not one still held or one with no lease", async (db) => {
  // The third, a command-line run, has no lease.
  const [expired, live, , parked] = await seedJobs(db, [{ state: "running" }, { state: "running" }, { state: "running", requested_by: "cli" }, { state: "waiting" }]);
  const q = queryDb(db);
  const past = new Date(Date.now() - 1000).toISOString(), later = new Date(Date.now() + 60_000).toISOString();
  await q.run(q.k.updateTable("jobs").set({ held_by: "pod-a:1", held_until: past }).where("id", "in", [expired!, parked!]));
  await q.run(q.k.updateTable("jobs").set({ held_by: "pod-a:1", held_until: later }).where("id", "=", live!));
  assert.deepEqual((await expiredHolds(db)).map((r) => r.id), [expired]);
  return null;
});

/** Runs `fn` with this process's clock (Date) `skewMs` off the real time; the database's clock stays right. */
async function withSkewedClock<T>(skewMs: number, fn: () => Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ["Date"], now: Date.now() + skewMs });
  try {
    return await fn();
  } finally {
    mock.timers.reset();
  }
}

both("job leases are written and judged on the server's clock: a process whose clock runs fast or slow agrees on a live lease", async (db) => {
  const [fastRead, slowClaim] = await seedJobs(db, [{ step: "review", repo: "app" }, { step: "review", repo: "lib" }]);
  const rules = (repo: string) => ({ step: "review", repo, number: null, cap: null, mutexSteps: [], logPath: "/tmp/x.log" });
  assert.notEqual(await claimJob(db, { ...rules("app"), id: fastRead!, holder: "pod-a:1" }), null);
  // A claim made by a process whose clock runs 5 minutes slow still takes a lease that has not already run out.
  assert.notEqual(await withSkewedClock(-300_000, () => claimJob(db, { ...rules("lib"), id: slowClaim!, holder: "pod-b:1" })), null);
  assert.ok((await loadJobs(db, [slowClaim!])).get(slowClaim!)!.held_until! > await serverNowIso(db), "the slow process's lease runs ahead of the server's clock");
  // A process whose clock runs 5 minutes fast finds neither lease run out.
  assert.deepEqual(await withSkewedClock(300_000, () => expiredHolds(db)), []);
  return null;
});

both("claimReady: two holders claim disjoint jobs, at once too, and a job whose work another claim took stays queued", async (db) => {
  const ids = await seedJobs(db, [
    { step: "review", repo: "app" }, { step: "review", repo: "app" }, { step: "review", repo: "lib" }, { step: "review", repo: "web" }, { step: "sync", repo: null }, { step: "review", repo: "doc" },
  ]);
  const rules = (j: ReadyJob): ClaimRules | null => ({ step: j.step, repo: j.repo, number: null, cap: null, mutexSteps: [], logPath: `/tmp/job-${j.id}.log` });
  const [a, b] = await Promise.all([claimReady(db, { holder: "pod-a:1", limit: 3, rules }), claimReady(db, { holder: "pod-b:1", limit: 3, rules })]);
  const claimed = [...a, ...b].map((j) => j.id);
  assert.equal(new Set(claimed).size, claimed.length, "no job is claimed twice");
  const rows = await loadJobs(db, ids);
  for (const j of a) assert.equal(rows.get(j.id)!.held_by, "pod-a:1");
  for (const j of b) assert.equal(rows.get(j.id)!.held_by, "pod-b:1");
  // The two reviews of `app` are the same work: one runs, the other stays queued.
  assert.equal([ids[0], ids[1]].filter((id) => rows.get(id!)!.state === "running").length, 1);
  assert.equal(claimed.length, ids.length - 1);
  assert.deepEqual(await claimReady(db, { holder: "pod-c:1", limit: 3, rules: () => null }), [], "a holder that runs none of the steps claims nothing");
  return claimed.length;
});

both("claimReady reads past full pages of blocked or unclaimable queued rows", async (db) => {
  // For limit 1 a page is 4 rows: 8 reviews of `app` blocked by the running one fill two pages, 4 rows rules leave queued a third.
  const ids = await seedJobs(db, [
    { step: "review", repo: "app", state: "running" },
    ...Array.from({ length: 8 }, () => ({ step: "review", repo: "app" })),
    ...Array.from({ length: 4 }, (_, i) => ({ step: "other", repo: `o${i}` })),
    { step: "review", repo: "lib" }, { step: "review", repo: "web" },
  ]);
  const lib = ids.length - 2, web = ids.length - 1;
  const rules = (j: ReadyJob): ClaimRules | null => (j.step === "other" ? null : { step: j.step, repo: j.repo, number: null, cap: null, mutexSteps: [], logPath: `/tmp/job-${j.id}.log` });
  const at = (jobs: { id: number }[]): number[] => jobs.map((j) => ids.indexOf(j.id));
  const first = at(await claimReady(db, { holder: "pod-a:1", limit: 1, rules }));
  assert.deepEqual(first, [lib], "the claimable job behind the blocked and unclaimable rows is claimed");
  const rows = await loadJobs(db, ids);
  assert.deepEqual(ids.slice(1).map((id) => rows.get(id)!.state), ids.slice(1).map((_, i) => (i + 1 === lib ? "running" : "queued")), "the rest stays queued");
  const second = at(await claimReady(db, { holder: "pod-a:1", limit: 1, rules }));
  assert.deepEqual(second, [web]);
  return [first, second];
});
