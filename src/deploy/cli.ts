// Deliberately operator-invoked; do not run under a unit restarted by the release hook.
import { closeDb, openDb } from "../db/open.ts";
import { DeployRefused, deployRemote } from "./push.ts";
import { openOperatorGit } from "./operator-git.ts";
import { deployStatus, executeDeploy, reconcileDeploy } from "./requests.ts";

export const commands = {
  "deploy-run": {
    summary: "Run an MCP deployment request from the independent operator shell",
    async run(args: string[]): Promise<void> {
      const remote = deployRemote();
      if (args.length !== 1 || !remote) {
        console.error("Usage: autocraft-server deploy-run REQUEST_ID (configure AUTOCRAFT_DEPLOY_REMOTE and AUTOCRAFT_DEPLOY_GIT_DIR for this process).");
        process.exitCode = 2;
        return;
      }
      try {
        const git = await openOperatorGit();
        const db = await openDb();
        const state = await executeDeploy(db, args[0]!, remote, git);
        console.log(await deployStatus(db, args[0]!));
        if (state !== "already-current" && state !== "hook-completed") process.exitCode = 1;
      } catch (e) {
        console.error(e instanceof DeployRefused ? e.message : "Could not confirm the attempt. Inspect the persisted status and running release before trying again.");
        process.exitCode = 1;
      } finally { await closeDb(); }
    },
  },
  "deploy-reconcile": {
    summary: "Reconcile an uncertain deploy after manually verifying that the receiver is idle",
    async run(args: string[]): Promise<void> {
      if (args.length !== 2 || args[1] !== "--verified-receiver-settled") {
        console.error("Usage: autocraft-server deploy-reconcile REQUEST_ID --verified-receiver-settled (confirm the original client stopped and verify the receiver's hook, branch, and live release first).");
        process.exitCode = 2;
        return;
      }
      try {
        await openOperatorGit();
        const db = await openDb();
        await reconcileDeploy(db, args[0]!);
        console.log(await deployStatus(db, args[0]!));
      } catch (e) {
        console.error(e instanceof DeployRefused ? e.message : "Could not record reconciliation. Inspect deploy_status.");
        process.exitCode = 1;
      } finally { await closeDb(); }
    },
  },
};
