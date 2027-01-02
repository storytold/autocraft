// The files a review could not open (design 3.3): the binary files the reviewed diff adds or changes, less the images the
// session opened. A review reads text files and PNG, JPEG, GIF and WebP images; any other binary file (a Word document, a PDF, a
// font, an archive) nobody at AutoCraft looked inside. The list is worked out from the diff and the session's own tool calls,
// never from the model's words, and posted as information only: it is no finding, blocks nothing and asks nothing.
import { posix } from "node:path";
import { t } from "../../i18n/index.ts";
import { BLOB_CHARS, listedKey, type UnopenedFile } from "../contract.ts";
import { splitDiff } from "./diff.ts";

/** The image types the session's read tool shows (src/build/workspace-tools.ts read), by file extension. */
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

/** Whether a path names an image the session's read tool can show. */
export const isImagePath = (path: string): boolean => IMAGE.test(path);

/** The new side of a file section's `index <old>..<new>` line, cut to BLOB_CHARS; undefined when the section has none. */
export function newBlobOf(head: readonly string[]): string | undefined {
  for (const l of head) {
    const m = /^index [0-9a-f]+\.\.([0-9a-f]+)/.exec(l);
    if (m) return /^0+$/.test(m[1]!) ? undefined : m[1]!.slice(0, BLOB_CHARS);
  }
  return undefined;
}

/** Whether a file section's header lines say its content is binary. */
export const binaryHead = (head: readonly string[]): boolean => head.some((l) => l.startsWith("Binary files ") || l.startsWith("GIT binary patch"));

/**
 * The binary files a diff adds, changes, or renames with a change, each with its status, the new blob id (its first BLOB_CHARS
 * characters) and whether it is an image. A deleted file is left out, and so is a rename that keeps the content (its section has
 * no binary line). Each path once; lines marked "(gone)" of an own-diff delta are no file header and are not read.
 */
export function binaryFilesOf(diff: string | null | undefined): UnopenedFile[] {
  if (!diff) return [];
  const out = new Map<string, UnopenedFile>();
  for (const f of splitDiff(diff)) {
    if (!binaryHead(f.head) || f.head.some((l) => l.startsWith("deleted file mode"))) continue;
    if (f.path === "?" || /\/dev\/null$/.test(f.path)) continue;
    const added = f.head.some((l) => l.startsWith("new file mode") || l.startsWith("copy to "));
    const renamed = !added && f.head.some((l) => l.startsWith("rename to "));
    const blob = newBlobOf(f.head);
    out.set(f.path, { path: f.path, status: added ? "added" : renamed ? "renamed" : "modified", ...(blob && { blob }), ...(isImagePath(f.path) && { image: true as const }) });
  }
  return [...out.values()];
}

/**
 * The paths of the images the harness recorded as opened (SessionReport `opened`, set by the review's turn wrapper, never the
 * model), relative to /work/src and normalised; a path outside /work/src is left out.
 */
export function openedPaths(v: unknown): Set<string> {
  const out = new Set<string>();
  if (!Array.isArray(v)) return out;
  for (const x of v) {
    if (typeof x !== "string" || !x.trim()) continue;
    let p = posix.normalize(x.trim());
    if (p.startsWith("/")) {
      if (!p.startsWith("/work/src/")) continue;
      p = p.slice("/work/src/".length);
    }
    p = p.replace(/^\.\//, "");
    if (!p || p === "." || p.startsWith("../") || p === "..") continue;
    out.add(p);
  }
  return out;
}

/**
 * The binary files of a review's diff that it lists: those no earlier review of the item listed at the same blob (`listed`, of
 * listedKey), each with its size where `sizes` has it.
 */
export function unlistedBinaries(binaries: readonly UnopenedFile[], listed: ReadonlySet<string>, sizes: ReadonlyMap<string, number>): UnopenedFile[] {
  return binaries.filter((f) => !f.blob || !listed.has(listedKey(f))).map((f) => {
    const bytes = sizes.get(f.path);
    return bytes === undefined ? f : { ...f, bytes };
  });
}

/** The files a review lists as not checked: every binary file but an image the session opened, which it looked at. */
export function unopenedOf(binaries: readonly UnopenedFile[], opened: ReadonlySet<string>): UnopenedFile[] {
  return binaries.filter((f) => !(f.image && opened.has(f.path)));
}

/** A size as people read it: bytes, KB or MB (1024 each), one decimal under ten. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return t("{n} bytes", { n: bytes });
  const kb = bytes / 1024;
  if (kb < 1024) return t("{n} KB", { n: kb < 10 ? Math.round(kb * 10) / 10 : Math.round(kb) });
  const mb = kb / 1024;
  return t("{n} MB", { n: mb < 10 ? Math.round(mb * 10) / 10 : Math.round(mb) });
}

/** The most files the section shows; the rest are counted. */
export const NOT_CHECKED_SHOWN = 50;

function statusWord(s: UnopenedFile["status"]): string {
  switch (s) {
    case "added": return t("added");
    case "modified": return t("modified");
    case "renamed": return t("renamed");
  }
}

/**
 * The Not checked section of a review's post and of the status comment: a bold lead, then one line per file with its status, its
 * size when known and, for an image the session could have opened, "not opened". Empty for no file. A path is shown in a code span
 * with its backticks and line breaks taken out, so it cannot end the span.
 */
export function notCheckedSection(files: readonly UnopenedFile[] | null | undefined): string {
  if (!files?.length) return "";
  const lead = files.every((f) => f.image) ? t("AutoCraft did not open these files.") : t("AutoCraft could not open these files.");
  const lines = files.slice(0, NOT_CHECKED_SHOWN).map((f) => {
    const what = [statusWord(f.status), ...(f.bytes !== undefined ? [sizeText(f.bytes)] : []), ...(f.image ? [t("not opened")] : [])].join(", ");
    return `- \`${f.path.replace(/[`\r\n]/g, "")}\` (${what})`;
  });
  const more = files.length > NOT_CHECKED_SHOWN ? [t("- and {count} more", { count: files.length - NOT_CHECKED_SHOWN })] : [];
  return [`**${t("Not checked:")}** ${lead}`, ...lines, ...more].join("\n");
}
