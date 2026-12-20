// Deliberately operator-invoked; do not run under a unit restarted by the release hook.
import { closeDb, openDb } from "../db/open.ts";
import { DeployRefused, deployRemote } from "./push.ts";
import { deployStatus, executeDeploy } from "./requests.ts";

export const commands = {
  "deploy-run": {
    summary: "Run an MCP deployment request from the independent operator shell",
    async run(args: string[]): Promise<void> {
      const remote = deployRemote();
      if (args.length !== 1 || !remote) {
        console.error("Usage: autocraft-server deploy-run REQUEST_ID (configure AUTOCRAFT_DEPLOY_REMOTE for this process).");
        process.exitCode = 2;
        return;
      }
      try {
        const db = await openDb();
        const state = await executeDeploy(db, args[0]!, remote);
        console.log(await deployStatus(db, args[0]!));
        if (state !== "ref-updated" && state !== "already-current" && state !== "hook-completed") process.exitCode = 1;
      } catch (e) {
        console.error(e instanceof DeployRefused ? e.message : "Could not confirm the attempt. Inspect the persisted status and running release before trying again.");
        process.exitCode = 1;
      } finally { await closeDb(); }
    },
  },
};
