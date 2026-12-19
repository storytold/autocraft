// Links to issues and pull requests in a text. Used by the server and the dashboard, so it reads no environment: the caller gives the host.

export type ItemLink = { owner: string; repo: string; kind: "issues" | "pull"; number: number };

/**
 * The rest of a URL: to whitespace, a double quote, backtick or angle bracket, a closing bracket it did not open (a Markdown link's), or a
 * comma or semicolon before `next`, with the single quotes around either URL of a quoted list. Any other single quote is part of the URL.
 */
const urlRest = (next: string): string =>
  String.raw`(?:\([^\s()<>"${"`"}]*\)|\[[^\s\[\]<>"${"`"}]*\]|[^\s)\]<>"${"`"},;']|(?!'?[,;]'?(?:${next}))[,;'])`;

/**
 * The item links of `text` on the GitHub host that the regular-expression fragment `host` matches, in order: URLs whose own host it is,
 * and links written without a scheme. A host in another URL's path, query or fragment is no link.
 */
export function itemLinks(text: string, host: string): ItemLink[] {
  const item = String.raw`${host}\/([\w.-]+)\/([\w.-]+)\/(issues|pull)\/(\d+)`;
  const own = new RegExp(String.raw`^(?:https?:\/\/)?${item}`, "i");
  const scheme = String.raw`https?:\/\/`;
  // URLs come first in the alternation, so one is taken whole before anything inside it can be read as a link of its own. After an item's
  // own URL a list may go on without a scheme; in another URL such text is part of its path or query, unless the URL is an
  // entry of a quoted list: it opened with a single quote and holds none before the one that closes it.
  const candidates = new RegExp(String.raw`${scheme}${item}${urlRest(`${scheme}|${item}`)}*|(?<=')${scheme}[^\s<>"'${"`"}]+(?='[,;]'${item})|${scheme}${urlRest(scheme)}+|(?<![\w.\/@=?&#%-])${item}`, "gi");
  return [...text.matchAll(candidates)].flatMap(([s]) => {
    const m = own.exec(s);
    return m ? [{ owner: m[1]!, repo: m[2]!, kind: m[3]!.toLowerCase() as ItemLink["kind"], number: Number(m[4]) }] : [];
  });
}
