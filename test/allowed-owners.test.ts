// The GitHub App's allowed owners: turning enforcement on removes nothing that exists; afterwards an installation on an
// account that is not listed is uninstalled through the audited write, unless it covers a tracked repo; installations
// match the list by account id; owners of tracked repos and of the app stay on the list.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ackRemovals, AllowedOwnerError, allowedOwners, allowOwner, installationEvent, removeOwner, sweepInstallations, unackedRemovals } from "../src/github/allowed-owners.ts";
import type { AppSecrets } from "../src/dash/server/config.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "allowed-owners-test-"));
const db = await connectDb(join(dir, "a.db"));
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const app: AppSecrets = { id: "1", slug: "autocraft-test", privateKey: PEM, clientId: "Iv1.test", clientSecret: "s", webhookSecret: "w", owner: { login: "glasswing", type: "Organization" } };
let github: Server;
let apiBase = "";
let listed = 0;
const deleted: string[] = [];
// Installation id → account and the repos it covers (each with its GitHub repo id).
// mirrorco/photocraft is a different repo (id 2001) that only shares the tracked repo's name (id 1001).
// shadowco/hidden shares the name of a tracked repo whose read returns 404 (unreadable), so it stays kept.
const INSTALLS: Record<number, { login: string; id: number; repos: { id: number; full_name: string }[] }> = {
  1: { login: "Glasswing", id: 101, repos: [] },
  2: { login: "lumenworks", id: 102, repos: [{ id: 1002, full_name: "lumenworks/inkwell" }] },
  3: { login: "storytold", id: 103, repos: [{ id: 1001, full_name: "storytold/photocraft" }] },
  4: { login: "mirrorco", id: 104, repos: [{ id: 2001, full_name: "mirrorco/photocraft" }] },
  5: { login: "shadowco", id: 105, repos: [{ id: 3001, full_name: "shadowco/hidden" }] },
};
let photocraftOwner = "storytold";
const log = () => {};

before(async () => {
  github = createServer((req, res) => {
    const url = req.url ?? "";
    const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.method === "GET" && url.startsWith("/app/installations?")) {
      listed++;
      return send(200, url.includes("page=1") ? Object.entries(INSTALLS).map(([id, a]) => ({ id: Number(id), account: { login: a.login, id: a.id, type: "Organization" }, repository_selection: "all" })) : []);
    }
    const token = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url);
    if (req.method === "POST" && token) return send(201, { token: `t${token[1]}` });
    if (url.startsWith("/installation/repositories")) {
      const id = Number((req.headers.authorization ?? "").replace("Bearer t", ""));
      return send(200, { repositories: INSTALLS[id]?.repos ?? [] });
    }
    if (req.method === "GET" && url === "/repos/storytold/photocraft") {
      if (photocraftOwner !== "storytold") {
        res.writeHead(301, { location: `/repos/${photocraftOwner}/photocraft` });
        return void res.end();
      }
      return send(200, { id: 1001, full_name: "storytold/photocraft" });
    }
    if (req.method === "GET" && url === "/repos/storytold-studio/photocraft") {
      return send(200, { id: 1001, full_name: "storytold-studio/photocraft" });
    }
    if (url === "/users/harborlight") return send(200, { id: 500, login: "harborlight" });
    const del = /^\/app\/installations\/(\d+)$/.exec(url);
    if (req.method === "DELETE" && del) {
      deleted.push(url);
      if (del[1] === "9") return send(404, {});
      delete INSTALLS[Number(del[1])];
      res.writeHead(204);
      return void res.end();
    }
    send(404, {});
  });
  await new Promise<void>((r) => github.listen(0, "127.0.0.1", r));
  apiBase = `http://127.0.0.1:${(github.address() as AddressInfo).port}`;
  await putRepos(db, [{ name: "photocraft", owner: "storytold" }, { name: "hidden", owner: "oldorg" }]);
  await db.run(db.k.insertInto("main.tracked_repos").values([{ name: "photocraft" }, { name: "hidden" }]).onConflict((oc) => oc.column("name").doNothing()));
});
after(async () => {
  await new Promise((r) => github.close(r));
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("enforcement removes only installations it may, matching accounts by id and confirming bare-name repo matches by repo id", async () => {
  assert.equal(await sweepInstallations(db, app, { apiBase, log }), 0);
  assert.equal(listed + deleted.length, 0);

  // Turning enforcement on lists every installed account with the one allowed, so nothing is removed.
  await allowOwner(db, "op", "harborlight", app, { apiBase });
  const logins = (await allowedOwners(db)).map((o) => o.login.toLowerCase());
  for (const l of ["harborlight", "glasswing", "lumenworks", "storytold", "mirrorco", "shadowco"]) assert.ok(logins.includes(l), l);
  assert.equal(await sweepInstallations(db, app, { apiBase, log }), 0);
  assert.deepEqual(deleted, []);

  // Owners of a tracked repo and of the app stay; an installation covering an unreadable tracked repo name stays;
  // an account whose repo only shares the tracked repo's name (different repo id) can be taken off the list.
  const deps = { apiBase };
  await assert.rejects(removeOwner(db, "op", "storytold", app, deps), AllowedOwnerError);
  await assert.rejects(removeOwner(db, "op", "glasswing", app, deps), AllowedOwnerError);
  await assert.rejects(removeOwner(db, "op", "shadowco", app, deps), AllowedOwnerError);
  assert.equal(await removeOwner(db, "op", "lumenworks", app, deps), true);
  assert.equal(await removeOwner(db, "op", "mirrorco", app, deps), true);
  const unlist = (login: string) => db.run(db.k.deleteFrom("app_allowed_owners").where("login", "=", login));
  await unlist("shadowco");

  // lumenworks and mirrorco (same-name repo, different id) are removed; shadowco (unreadable tracked repo) is kept and refused.
  assert.equal(await sweepInstallations(db, app, { apiBase, log }), 2);
  assert.deepEqual(deleted.sort(), ["/app/installations/2", "/app/installations/4"]);
  const row = await db.get(db.k.selectFrom("audit").select(["details"]).where("action", "=", "app-install-removed").where("target", "=", "lumenworks"));
  const d = JSON.parse(row!.details!) as { state: string; installation: number; identity: string; accountId: number };
  assert.deepEqual([d.state, d.installation, d.identity, d.accountId], ["done", 2, "app", 102]);
  const warned = await unackedRemovals(db, Date.now());
  assert.ok(warned.some((r) => r.account === "lumenworks" && !r.refused));
  assert.ok(warned.some((r) => r.account === "mirrorco" && !r.refused));
  assert.ok(warned.some((r) => r.account === "shadowco" && r.refused === "shadowco/hidden"));

  // storytold renames itself; `repos` still names the old login, and GitHub redirects /repos/storytold/photocraft to the
  // same repo id (1001). Its row follows the id, cannot be removed, and even unlisted the installation stays.
  photocraftOwner = "storytold-studio";
  INSTALLS[3] = { login: "storytold-studio", id: 103, repos: [{ id: 1001, full_name: "storytold-studio/photocraft" }] };
  assert.equal(await sweepInstallations(db, app, { apiBase, log }), 0);
  assert.ok((await allowedOwners(db)).some((o) => o.login === "storytold-studio" && o.accountId === 103));
  await assert.rejects(removeOwner(db, "op", "storytold-studio", app, deps), AllowedOwnerError);
  await unlist("storytold-studio");
  assert.equal(await sweepInstallations(db, app, { apiBase, log }), 0);
  assert.deepEqual(deleted.sort(), ["/app/installations/2", "/app/installations/4"]);
  const afterRename = await unackedRemovals(db, Date.now());
  assert.ok(afterRename.some((r) => r.account === "storytold-studio" && r.refused === "storytold-studio/photocraft"));

  // A renamed account matches its row by id and keeps its installation; the row takes the new login.
  assert.equal(await installationEvent(db, "installation", { action: "created", installation: { id: 7, account: { login: "harborlight-studio", id: 500 } } }, { app, apiBase, log }), false);
  assert.ok((await allowedOwners(db)).some((o) => o.login === "harborlight-studio" && o.accountId === 500));
  // A reused login under another id does not.
  assert.equal(await installationEvent(db, "installation", { action: "created", installation: { id: 8, account: { login: "harborlight", id: 501 } } }, { app, apiBase, log }), true);

  // An installation GitHub no longer has counts as removed without a warning.
  await ackRemovals(db, "op");
  assert.equal(await installationEvent(db, "installation", { action: "created", installation: { id: 9, account: { login: "elsewhere", id: 900 } } }, { app, apiBase, log }), true);
  assert.equal((await unackedRemovals(db, Date.now() + 1000)).length, 0);
});
