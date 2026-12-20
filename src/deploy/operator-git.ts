// Production transport lives in the operator's private bare clone, not the service's fixup cache.
import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { envVar } from "../env.ts";
import { type Exec } from "../github/exec.ts";
import { Git, fixupDir } from "../github/git.ts";
import { markUnsent } from "../github/unsent.ts";
import { DeployRefused } from "./push.ts";

const LIMIT = 128 * 1024;
const GRACE_MS = 2_000;

/** Bound both the process group and pipe settlement. A local timeout says nothing about the receiver. */
export const operatorExec: Exec = (cmd, args, opts = {}) => new Promise((finish, reject) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const child = spawn(cmd, args, {
    cwd: opts.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, ...opts.env, GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C" },
  });
  let stdout = "", stderr = "", overflow = false, expired = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const stop = (signal: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    try { process.kill(-child.pid, signal); } catch { /* group has already exited */ }
  };
  const deadline = setTimeout(() => {
    expired = true;
    stop("SIGTERM");
    grace = setTimeout(() => {
      stop("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      finish({ code: 1, stdout: "", stderr: "", signal: "SIGKILL" });
    }, GRACE_MS);
  }, opts.timeoutMs ?? 300_000);
  const clear = () => { clearTimeout(deadline); clearTimeout(grace); };
  child.stdout.setEncoding("utf8").on("data", (part: string) => {
    if (stdout.length + part.length > LIMIT) overflow = true;
    else stdout += part;
  });
  child.stderr.setEncoding("utf8").on("data", (part: string) => {
    stderr = (stderr + part).slice(-LIMIT);
  });
  child.stdout.on("error", () => { overflow = true; });
  child.stderr.on("error", () => { overflow = true; });
  child.once("error", (e) => { clear(); reject(child.pid === undefined ? markUnsent(e) : e); });
  child.once("close", (code, signal) => {
    if (expired) stop("SIGKILL");
    clear();
    finish({ code: code ?? 1, stdout: overflow ? "" : stdout, stderr: overflow ? "" : stderr,
      ...(expired ? { signal: "SIGTERM" } : signal ? { signal } : {}) });
  });
});

const inside = (base: string, path: string): boolean => {
  const rel = relative(base, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
};

/** No repository initialization, shared object stores, or dashboard cache fallback on the operator path. */
export async function openOperatorGit(path = envVar("DEPLOY_GIT_DIR")): Promise<Git> {
  const uid = process.getuid?.();
  if (uid === undefined || !path || !isAbsolute(path)) throw new DeployRefused("configure AUTOCRAFT_DEPLOY_GIT_DIR with the absolute path to an operator-owned bare clone on Unix");
  try {
    const dir = await realpath(path);
    const cache = await realpath(fixupDir()).catch(() => resolve(fixupDir()));
    if (dir !== resolve(path) || inside(cache, dir) || inside(dir, cache)) throw new Error("not isolated");
    // An operator-private parent also prevents another account from replacing the checkout.
    const parent = await lstat(dirname(dir));
    const root = await lstat(dir);
    if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o077) || !root.isDirectory() || root.uid !== uid || (root.mode & 0o022)) throw new Error("not private");
    for (const name of ["config", "HEAD", "objects"]) {
      const entry = await lstat(join(dir, name));
      if ((name === "objects" ? !entry.isDirectory() : !entry.isFile()) || entry.uid !== uid || (entry.mode & 0o022)) throw new Error("not privately owned");
    }
    for (const name of ["objects/info/alternates", "objects/info/http-alternates", "commondir"]) {
      const present = await lstat(join(dir, name)).then(() => true, (e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
        return false;
      });
      if (present) throw new Error("shared object storage");
    }
    if (await realpath(join(dir, "objects")) !== join(dir, "objects")) throw new Error("redirected objects");
    const git = new Git(operatorExec, dirname(dir), basename(dir));
    const bare = await git.git(["rev-parse", "--is-bare-repository"], { retryLocks: false });
    if (bare.code !== 0 || bare.stdout.trim() !== "true") throw new Error("not a bare clone");
    return git;
  } catch {
    throw new DeployRefused("deployment needs a standalone bare clone inside an operator-owned 0700 directory outside the dashboard cache");
  }
}
