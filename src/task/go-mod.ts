// The gate's reading of a go.mod (design 3.2 step 3): which direct module requirements and module replacements a change adds,
// changes or drops. A requirement marked `// indirect` is the module graph's, as a pnpm lockfile's indirect packages are.

/** A direct requirement or a module replacement that differs between the two sides; `version` and `kept` as after the change. */
export type GoModChange = { module: string; version: string | null; kept: boolean };

/**
 * A go.mod line's tokens and its comment (the text after a `//` outside a string, null: none). A quoted string ("…" or `…`)
 * is one token, kept as written with its quotes, so a `//` or a space inside it is the string's; `(`, `)` and `=>` are tokens.
 */
function tokens(line: string): { words: string[]; comment: string | null } {
  const words: string[] = [];
  let i = 0;
  while (i < line.length) {
    const c = line[i]!;
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }
    if (line.startsWith("//", i)) return { words, comment: line.slice(i + 2) };
    let j = i + 1;
    if (c === '"') {
      while (j < line.length && line[j] !== '"') j += line[j] === "\\" ? 2 : 1;
      j = Math.min(j + 1, line.length);
    } else if (c === "`") {
      const end = line.indexOf("`", j);
      j = end < 0 ? line.length : end + 1;
    } else if (line.startsWith("=>", i)) {
      j = i + 2;
    } else if (c !== "(" && c !== ")") {
      while (j < line.length && !/[\s"`()]/.test(line[j]!) && !line.startsWith("//", j) && !line.startsWith("=>", j)) j++;
    }
    words.push(line.slice(i, j));
    i = j;
  }
  return { words, comment: null };
}

/** Go's indirect marker: a comment that is `indirect` alone, or starts with `indirect;` and goes on (golang.org/x/mod's isIndirect). */
function isIndirect(comment: string | null): boolean {
  const f = (comment ?? "").trim().split(/\s+/).filter(Boolean);
  return (f.length === 1 && f[0] === "indirect") || (f.length > 1 && f[0] === "indirect;");
}

/** A module path token without its quotes, for naming it; the token as written decides identity. */
function unquote(token: string): string {
  if (token.startsWith("`")) return token.slice(1, -1);
  if (token.startsWith('"')) {
    try { return JSON.parse(token) as string; } catch { return token.slice(1, -1); }
  }
  return token;
}

/**
 * The direct requirements (`require path version`, without Go's indirect marker) and the replacements (`replace path [version]
 * => target [version]`) of a go.mod, keyed by what Go keys them by (a replacement by its module path and, when it names one,
 * the version it replaces), each with its module path and what it pins. Tokens are compared as written, so any change to a
 * quoted path is a change.
 */
export function goModEntries(text: string): Map<string, { module: string; value: string }> {
  const out = new Map<string, { module: string; value: string }>();
  let block: string | null = null;
  for (const raw of text.split("\n")) {
    const { words, comment } = tokens(raw);
    if (!words.length) continue;
    if (block !== null) {
      if (words[0] === ")") { block = null; continue; }
      add(block, words, comment);
      continue;
    }
    if (words.length === 2 && words[1] === "(") { block = words[0]!; continue; }
    add(words[0]!, words.slice(1), comment);
  }
  return out;
  function add(verb: string, rest: string[], comment: string | null): void {
    if (verb === "require" && rest[0] && !isIndirect(comment)) {
      out.set(`require ${rest[0]}`, { module: unquote(rest[0]), value: rest[1] ?? "" });
    } else if (verb === "replace") {
      const arrow = rest.indexOf("=>");
      if (arrow < 1) return;
      const from = rest.slice(0, arrow).join(" ");
      out.set(`replace ${from}`, { module: unquote(rest[0]!), value: `${from} => ${rest.slice(arrow + 1).join(" ")}` });
    }
  }
}

/** The direct requirements and replacements that differ between the two sides of a go.mod (null: no such file). */
export function goModChanges(before: string | null, after: string | null): GoModChange[] {
  const was = before === null ? new Map<string, { module: string; value: string }>() : goModEntries(before);
  const now = after === null ? new Map<string, { module: string; value: string }>() : goModEntries(after);
  const out: GoModChange[] = [];
  for (const [key, e] of now) if (was.get(key)?.value !== e.value) out.push({ module: e.module, version: e.value, kept: true });
  for (const [key, e] of was) if (!now.has(key)) out.push({ module: e.module, version: null, kept: false });
  return out;
}

/** The file line of the first changed line of a go.mod patch that names `module`, added lines first. */
export function goModLineAt(patch: string, module: string): { line?: number } {
  let at = 0, removed = 0;
  let first: number | undefined, firstRemoved: number | undefined;
  for (const l of patch.split("\n")) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { removed = Number(h[1]); at = Number(h[2]); continue; }
    if (l.startsWith("+++") || l.startsWith("---")) continue;
    const named = l.slice(1).split(/[\s"`]+/).includes(module);
    if (l.startsWith("+")) { if (named && first === undefined) first = at; at++; }
    else if (l.startsWith("-")) { if (named && firstRemoved === undefined) firstRemoved = removed; removed++; }
    else if (l.startsWith(" ")) { at++; removed++; }
  }
  const line = first ?? firstRemoved;
  return line === undefined ? {} : { line };
}
