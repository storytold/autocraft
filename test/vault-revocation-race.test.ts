// The revocation queue under two connections: two sweeps (two processes in production) read the same queued grant, and the
// attempt's compare-and-set lets exactly one of them call the provider. Runs on SQLite, and on Postgres under `pnpm test:pg`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { addLogin, removeLogin } from "../src/access.ts";
import { pkceChallenge, TokenBox } from "../src/dash/server/crypto.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { saveUserTokens } from "../src/dash/server/user-tokens.ts";
import { Vault } from "../src/github/vault.ts";
import { testDatabase } from "./test-db.ts";

const REDIRECT = "http://localhost/cb";
const LOGIN = "example-user";

/** A provider whose grant revoke takes a while, so both sweeps read the row before either finishes it, and counts its calls. */
class SlowProvider extends FakeProvider {
  grantCalls = 0;
  override async revokeGrant(access: string): Promise<void> {
    this.grantCalls++;
    await new Promise((r) => setTimeout(r, 30));
    return super.revokeGrant(access);
  }
}

test("two sweeps over two connections that read one queued grant revoke it at the provider once", async () => {
  const t = await testDatabase();
  try {
    const db = await t.open({ app: true });
    const other = await t.open({ app: true });
    const box = new TokenBox("test-session-key-test-session-key-0");
    const provider = new SlowProvider(null);

    await addLogin(db, "op", LOGIN, "viewer", null);
    const tokens = (await provider.exchange(provider.issueCode(LOGIN, pkceChallenge("v"), REDIRECT), "v", REDIRECT))!;
    await saveUserTokens(db, box, LOGIN, 1, tokens);
    await removeLogin(db, "op", LOGIN);

    await Promise.all([
      new Vault(db, box, provider).sweepRevocations(),
      new Vault(other, box, provider).sweepRevocations(),
    ]);

    assert.equal(provider.grantCalls, 1, "one sweep called the provider; the other skipped the row it had claimed");
    assert.deepEqual(provider.revokedGrants, [tokens.access]);
    assert.equal(await db.get(db.k.selectFrom("user_token_revocations").select((eb) => eb.lit(1).as("one"))), undefined, "the row is finished");
    assert.equal(await new Vault(other, box, provider).sweepRevocations(), 0, "a later sweep finds nothing to do");
    assert.equal(provider.grantCalls, 1);
  } finally {
    await t.close();
  }
});
