// The lint of a Go repo (design 3.2 step 4): gofmt on the .go files a change touches and go vet on the changed tree, both from
// the Go installation in the toolchain image (src/worker/go.ts goLintPlan). A file gofmt would change, a go vet finding on a
// line the change added, and a type error anywhere (the change broke the package) go back to the model.
import { patchLines } from "./index.ts";

/** The paths of the patch's `.go` files, new side (deleted files excluded). */
export function changedGoFiles(patch: string): string[] {
  return [...new Set(patchLines(patch).keys())].filter((p) => p.endsWith(".go"));
}

export type GoFinding = { file: string; line: number; message: string; typeError: boolean };

/** go vet's `path:line:col: message` lines; a type error is printed `vet: path:line:col: message`. */
const VET_LINE = /^(vet: )?(?:\.\/)?(\S+?\.go):(\d+):(?:\d+:)? (.*)$/;

/**
 * The go vet findings that belong to the patch: one on a line the patch added, or a type error anywhere, since the patch broke
 * the package's build. go vet that failed with no finding at all (a module it could not load, say) is one finding made of its
 * output's end.
 */
export function goVetFindings(output: string, exitCode: number, patch: string): GoFinding[] {
  const lines = patchLines(patch);
  // go vet runs in /src, the repository root, and names files from there (pkg/a.go, ./pkg/a.go or /src/pkg/a.go).
  const touched = (file: string, n: number): boolean => lines.get(file)?.has(n) ?? false;
  const out: GoFinding[] = [];
  let read = 0;
  for (const l of output.split("\n")) {
    const m = VET_LINE.exec(l.trim());
    if (!m) continue;
    read++;
    const f: GoFinding = { file: m[2]!.replace(/^\/src\//, ""), line: Number(m[3]), message: m[4]!, typeError: !!m[1] };
    if (f.typeError || touched(f.file, f.line)) out.push(f);
  }
  if (!read && exitCode !== 0) out.push({ file: "", line: 0, message: output.trim().split("\n").slice(-20).join("\n").slice(-2000) || `go vet exited ${exitCode} without output`, typeError: true });
  return out;
}
