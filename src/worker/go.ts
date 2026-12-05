import type { TaskStep } from "./types.ts";

/** Whether a toolchain name (src/build/toolchain-choice.ts) is a Go one: go-1.<minor>. */
export const isGoToolchain = (t: string): boolean => /^go-1\.\d+$/.test(t);
/** The Go minor a go-1.<minor> toolchain names. */
export const goMinorOf = (t: string): number => Number(t.slice("go-1.".length));

/** Where the official golang image installs Go; the image's own Go is the only one any step runs. */
const GOROOT = "/usr/local/go";

/**
 * Go's module cache, build cache and GOPATH. A build task keeps them on the task's volume (thrown away with the task, as its
 * CARGO_HOME is); a workspace on its own volume, beside the tree.
 */
export type GoDirs = { modcache: string; gocache: string; gopath: string };
const BUILD_DIRS: GoDirs = { modcache: "/cache/gomod", gocache: "/cache/gocache", gopath: "/cache/gopath" };
export const WORKSPACE_GO_DIRS: GoDirs = { modcache: "/work/go/mod", gocache: "/work/go/cache", gopath: "/work/go/path" };

/**
 * The fixed environment of every go command a step runs, nothing taken from the step's own environment or the repository:
 * the image's Go only (GOTOOLCHAIN=local, so a go.mod `toolchain` line never downloads another), no go env file (GOENV=off),
 * no private or insecure module patterns, and no version control tool (GOVCS). `online`: the public module proxy and
 * checksum database, else no proxy at all (GOPROXY=off), so an offline step fails at once on a module it lacks. Quoted for
 * the shell that runs it; `goroot` is the Go installation (the image's).
 */
function goEnv(d: GoDirs, o: { online: boolean; goflags: string; goroot?: string }): string {
  const vars = [
    `PATH=${o.goroot ?? GOROOT}/bin:/usr/bin:/bin`, "HOME=/tmp", `GOMODCACHE=${d.modcache}`, `GOCACHE=${d.gocache}`, `GOPATH=${d.gopath}`,
    "GOTOOLCHAIN=local", `GOFLAGS=${o.goflags}`, ...(o.online ? ["GOPROXY=https://proxy.golang.org", "GOSUMDB=sum.golang.org"] : ["GOPROXY=off"]),
    "GONOSUMDB=", "GONOSUMCHECK=", "GOPRIVATE=", "GONOPROXY=", "GOINSECURE=", "GOENV=off", "GOVCS=*:off",
  ];
  // Single quotes, except GOFLAGS's `$mod` (offline), which the step's own shell sets.
  return `env -i ${vars.map((v) => (v.includes("$mod") ? `"${v}"` : `'${v}'`)).join(" ")}`;
}

/** A backquote, which go.mod quotes raw strings with, for the shell text below (a template literal). */
const BQ = "`";

/** The exit code of a fetch the source check (GO_SOURCE_CHECK_SH) refused; the same as Node's, so one classifier reads both. */
export const GO_SOURCE_EXIT = 4;

/**
 * The fetch's source check, run with sh in the fetch's own copy of the tree before go reaches the network:
 * `sh -c GO_SOURCE_CHECK_SH check <repository root> <the image's Go version, e.g. go1.27.4; empty: not compared>`. It reads the
 * root go.mod, a root go.work and the go.mod of each module go.work uses, and refuses:
 * - a `replace` (in go.mod or go.work) whose target is a file system path outside the repository root, or a go.work `use`
 *   outside it (symbolic links resolved), and such a path quoted with an escape or a space, which Go decodes and this check
 *   does not;
 * - a missing root go.mod, and a missing root go.sum while go.mod requires a module that no file system replace stands in for
 *   and the tree has no vendor/modules.txt;
 * - a `go` line newer than the image's Go, which GOTOOLCHAIN=local refuses to build with.
 * A refusal prints AUTOCRAFT-REFUSED<tab>file<tab>value<tab>why lines on stderr, as Node's check does, and exits
 * GO_SOURCE_EXIT. Module (non-path) replacements are fetched through the proxy and checked against the checksum database
 * like any other module, so they pass.
 */
export const GO_SOURCE_CHECK_SH = String.raw`set -f
root=$(realpath -m -- "$1") || exit 2
have=$2
refusals=""
refuse() { refusals="$refusals$(printf 'AUTOCRAFT-REFUSED\t%s\t%s\t%s' "$1" "$2" "$3" | tr '\n\001' '  ')
"; }
inside() { p=$(realpath -m -- "$1") || return 1; case "$p" in "$root"|"$root"/*) return 0;; *) return 1;; esac; }
# One line per directive of a go.mod or go.work: "<verb><tab><args>", blocks opened. A comment is a // outside a quoted
# string ("…" or ${BQ}…${BQ}); quotes are dropped, a space or tab inside one becomes \001 and an escape stays as written, so
# the path checks below see a quoted path whole and refuse what they cannot read.
directives() {
  awk 'function clean(s,   out, i, c, q) {
      out = ""; q = ""
      for (i = 1; i <= length(s); i++) {
        c = substr(s, i, 1)
        if (q == "" && c == "/" && substr(s, i + 1, 1) == "/") break
        if (q == "" && (c == "\"" || c == "${BQ}")) { q = c; continue }
        if (q != "" && c == q) { q = ""; continue }
        if (q == "\"" && c == "\\") { out = out c substr(s, i + 1, 1); i++; continue }
        if (q != "" && (c == " " || c == "\t")) c = "\001"
        out = out c
      }
      return out
    }
    { $0 = clean($0); gsub(/\r/, ""); gsub(/\t/, " "); sub(/^ +/, ""); sub(/ +$/, "") }
    NF == 0 { next }
    block != "" { if ($1 == ")") { block = ""; next } print block "\t" $0; next }
    $NF == "(" || $1 ~ /\($/ { b = $1; sub(/\($/, "", b); block = b; next }
    { v = $1; $1 = ""; print v "\t" $0 }' "$1"
}
# The target of each replace in file $1 that is a file system path (./, ../ or absolute), or that was quoted with an escape or
# a space (which Go decodes, and this check does not), one per line.
paths() { directives "$1" | awk -F '\t' '$1 == "replace" { n = split($2, a, "=>"); split(a[n], t, " "); if (t[1] ~ /^(\.\.?(\/|$)|\/)/ || t[1] ~ /[\\\001]/) print t[1] }'; }
rel() { printf '%s\n' "$1" | awk -v r="$root/" 'index($0, r) == 1 { $0 = substr($0, length(r) + 1) } { printf "%s", $0 }'; }
# Whether a path from go.mod or go.work is one this check can read: no escape and no space.
plain() { case "$1" in *\\*|*$(printf '\001')*) return 1;; *) return 0;; esac; }
check_replaces() {
  dir=$(dirname -- "$1")
  for t in $(paths "$1"); do
    if ! plain "$t"; then refuse "$(rel "$1")" "$t" "a quoted replace path with an escape or a space, which AutoCraft does not read"; continue; fi
    case "$t" in /*) abs=$t;; *) abs=$dir/$t;; esac
    inside "$abs" || refuse "$(rel "$1")" "$t" "a replace path outside the repository"
  done
}
# Whether go.mod $1 requires a module that no file system replace stands in for, so its checksum must be in go.sum.
needs_sum() {
  directives "$1" | awk -F '\t' '
    $1 == "require" { split($2, r, " "); req[r[1]] = r[2] }
    $1 == "replace" { n = split($2, a, "=>"); split(a[1], f, " "); split(a[n], t, " "); if (t[1] ~ /^(\.\.?(\/|$)|\/)/) local[f[1]] = f[2] }
    END { for (m in req) if (!(m in local) || (local[m] != "" && local[m] != req[m])) exit 0; exit 1 }'
}
# Whether version $1 (1.27, 1.27.4, 1.27rc1) is newer than $2 (go1.27.4).
newer() { awk -v a="$1" -v b="$2" 'function parts(v, o,  n, i) { sub(/^go/, "", v); sub(/[^0-9.].*$/, "", v); n = split(v, o, "."); for (i = n + 1; i <= 3; i++) o[i] = 0 }
  BEGIN { parts(a, x); parts(b, y); for (i = 1; i <= 3; i++) { if (x[i] + 0 > y[i] + 0) exit 0; if (x[i] + 0 < y[i] + 0) exit 1 } exit 1 }'; }
check_go_line() {
  [ -n "$have" ] || return 0
  want=$(directives "$1" | awk -F '\t' '$1 == "go" { split($2, v, " "); print v[1]; exit }')
  [ -n "$want" ] && newer "$want" "$have" && refuse "$(rel "$1")" "go $want" "needs a newer Go than the toolchain image's $have"
}
mod=$root/go.mod
if [ ! -f "$mod" ]; then
  refuse "go.mod" "" "the repository root has no go.mod"
else
  check_replaces "$mod"
  check_go_line "$mod"
  if [ ! -f "$root/go.sum" ] && [ ! -f "$root/vendor/modules.txt" ] && needs_sum "$mod"; then
    refuse "go.sum" "" "go.mod requires modules from outside the repository but the repository root has no go.sum"
  fi
fi
work=$root/go.work
if [ -f "$work" ]; then
  check_replaces "$work"
  check_go_line "$work"
  for u in $(directives "$work" | awk -F '\t' '$1 == "use" { split($2, t, " "); print t[1] }'); do
    if ! plain "$u"; then refuse "go.work" "$u" "a quoted go.work use path with an escape or a space, which AutoCraft does not read"; continue; fi
    case "$u" in /*) abs=$u;; *) abs=$root/$u;; esac
    if ! inside "$abs"; then refuse "go.work" "$u" "a go.work use outside the repository"; continue; fi
    [ -f "$abs/go.mod" ] && check_replaces "$abs/go.mod"
  done
fi
if [ -n "$refusals" ]; then
  echo "AutoCraft refused the fetch: these module paths or files are outside what it fetches with (replace and go.work paths inside the repository, a go.mod and go.sum at its root, and a go line no newer than the image's Go):" >&2
  printf '%s' "$refusals" >&2
  exit ${GO_SOURCE_EXIT}
fi
exit 0`;

/** The line the fetch prints when the tree vendors its modules, so nothing is downloaded. */
export const GO_VENDORED = "vendor/modules.txt: the build uses the vendor directory; nothing to download";

/**
 * The networked fetch in `dir`, a copy of the tree the step may change: the source check (GO_SOURCE_CHECK_SH) first, then, unless
 * the tree vendors its modules (vendor/modules.txt), `go mod download`, under the fixed environment (goEnv) with the public
 * proxy and checksum database. `go mod download` reads go.mod and go.work and downloads module zips and go.mod files into
 * the module cache, verifying each against go.sum and the checksum database; it builds nothing and runs no code of the
 * repository or of a module (no cgo, no go generate, no tool from go.mod: GOTOOLCHAIN=local, and GOVCS=*:off with a proxy-only
 * GOPROXY, so no version control tool runs either). The CA file a mirror build pod sets passes through; the repository cannot
 * set it.
 */
export function goFetchScript(dir: string, dirs: GoDirs, o: { goroot?: string } = {}): string {
  const env = `${goEnv(dirs, { online: true, goflags: "-mod=readonly", ...o })} \${SSL_CERT_FILE:+"SSL_CERT_FILE=$SSL_CERT_FILE"}`;
  return [
    `cd ${dir} || exit 2`,
    `have=$(${env} go env GOVERSION 2>/dev/null)`,
    `check=$(cat <<'AUTOCRAFT_CHECK'\n${GO_SOURCE_CHECK_SH}\nAUTOCRAFT_CHECK\n)`,
    'sh -c "$check" check "$(pwd)" "$have" || exit $?',
    `if [ -f vendor/modules.txt ]; then echo "${GO_VENDORED}"; exit 0; fi`,
    `exec ${env} go mod download`,
  ].join("\n");
}

/** A build task's fetch: the step's source overlay is discarded after it, so what go writes there changes nothing else. */
export const GO_FETCH_SCRIPT = goFetchScript("/src", BUILD_DIRS);

/**
 * An offline go command in a build step: the fixed environment without a proxy, the vendor directory when the tree has
 * vendor/modules.txt and go.mod as it is otherwise, and no VCS stamp (the source has no .git).
 */
const offline = (cmd: string, goroot?: string): string => [
  "if [ -f vendor/modules.txt ]; then mod=-mod=vendor; else mod=-mod=readonly; fi",
  `exec ${goEnv(BUILD_DIRS, { online: false, goflags: "$mod -buildvcs=false", ...(goroot ? { goroot } : {}) })} ${cmd}`,
].join("\n");

/** The gofmt and go vet lint step's artifacts: the files gofmt would change, its errors, and go vet's output and exit code. */
export const GOFMT_ARTIFACT = "gofmt.txt";
export const GOFMT_ERR_ARTIFACT = "gofmt-err.txt";
export const GOVET_ARTIFACT = "govet.txt";
export const GOVET_CODE_ARTIFACT = "govet.code";
export const GO_LINT_STEP = "gofmt and vet";

export type GoPlanOptions = {
  /** Run go vet ./... as a step (the gate's build and test leaves it to the lint step, which reads it per line). */
  vet?: boolean;
  test?: boolean;
  fetchTimeoutSec?: number;
  buildTimeoutSec?: number;
  testTimeoutSec?: number;
  /** Globs under /out to return from the test step. */
  testArtifacts?: string[];
  /** The Go installation; the image's. */
  goroot?: string;
};

/**
 * Steps for a Go repo: `fetch deps` is the only step with network; build, vet and test then run offline on the modules it
 * downloaded (or the vendor directory). The source may be read-only and has no .git.
 */
export function goPlan(o: GoPlanOptions = {}): TaskStep[] {
  const steps: TaskStep[] = [
    { name: "fetch deps", cmd: ["sh", "-c", o.goroot ? goFetchScript("/src", BUILD_DIRS, { goroot: o.goroot }) : GO_FETCH_SCRIPT], network: "fetch", timeoutSec: o.fetchTimeoutSec ?? 900 },
    { name: "build", cmd: ["sh", "-c", offline("go build ./...", o.goroot)], network: "none", timeoutSec: o.buildTimeoutSec ?? 3600 },
  ];
  if (o.vet ?? true) steps.push({ name: "vet", cmd: ["sh", "-c", offline("go vet ./...", o.goroot)], network: "none", timeoutSec: o.buildTimeoutSec ?? 3600 });
  // go test runs part of go vet by itself; without a vet step that part is off too, so the lint step alone judges vet findings.
  if (o.test ?? true) steps.push({ name: "test", cmd: ["sh", "-c", offline(`go test${o.vet === false ? " -vet=off" : ""} ./...`, o.goroot)], network: "none", timeoutSec: o.testTimeoutSec ?? 3600, artifacts: o.testArtifacts });
  return steps;
}

/**
 * The gate's lint of a Go repo: the fetch, then one offline step that lists the named .go files gofmt would change (`gofmt -l`)
 * and runs go vet ./... to its end, and leaves both as artifacts. The step fails only when it cannot write them, so the gate
 * judges go vet's findings by the lines the change touched. Only what ships with Go: no other linter.
 */
export function goLintPlan(files: readonly string[]): TaskStep[] {
  const body = [
    `gofmt -l -- "$@" > /out/${GOFMT_ARTIFACT} 2> /out/${GOFMT_ERR_ARTIFACT}`,
    'if [ -s /out/gofmt.txt ]; then echo "gofmt would change:"; cat /out/gofmt.txt; fi',
    `(${offline("go vet ./...")}) > /out/${GOVET_ARTIFACT} 2>&1; echo $? > /out/${GOVET_CODE_ARTIFACT}`,
    `echo "go vet exited $(cat /out/${GOVET_CODE_ARTIFACT})"`,
    "exit 0",
  ].join("\n");
  return [
    goPlan()[0]!,
    { name: GO_LINT_STEP, cmd: ["sh", "-c", `PATH=${GOROOT}/bin:/usr/bin:/bin\n${body}`, "lint", ...files], network: "none", timeoutSec: 3600, artifacts: [GOFMT_ARTIFACT, GOFMT_ERR_ARTIFACT, GOVET_ARTIFACT, GOVET_CODE_ARTIFACT] },
  ];
}

/**
 * The workspace pod's Go settings: the module and build caches on its volume, the image's Go only and no proxy, so the
 * session's go commands take the modules the harness fetched and never wait on a network the pod does not have. GOFLAGS is
 * left unset, so go uses the vendor directory when the tree has one and go.mod as it is otherwise.
 */
export const goWorkspaceEnv = (): Record<string, string> => ({
  GOMODCACHE: WORKSPACE_GO_DIRS.modcache, GOCACHE: WORKSPACE_GO_DIRS.gocache, GOPATH: WORKSPACE_GO_DIRS.gopath, GOTOOLCHAIN: "local", GOPROXY: "off", GOENV: "off",
});
