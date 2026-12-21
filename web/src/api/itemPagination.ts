// A snooze changes the Items result set, so both cached and pending cursor pages belong to an older revision.
let revision = 0;
let snoozeKey = "";
let nextDeadline: string | null = null;
const listeners = new Set<() => void>();

/** Both writes and expiries change the active snoozes reported by the server. */
export function observeItemsSnoozes(key: string | undefined, next: string | null | undefined): void {
  // Older servers report only the nearest deadline.
  const advanced = nextDeadline !== null && (next === null || (next !== undefined && next > nextDeadline));
  const changed = key === undefined ? advanced : key !== snoozeKey;
  if (key !== undefined) snoozeKey = key;
  if (next !== undefined) nextDeadline = next;
  if (changed) {
    revision++;
    listeners.forEach((notify) => notify());
  }
}

export const itemsSnoozeRevision = () => revision;

export function subscribeItemsSnoozes(notify: () => void): () => void {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

export type ItemPage<Row> = { rows: Row[]; next: string | null };

export async function readLaterItemPages<Row>(page: ItemPage<Row>, limit: number, read: (cursor: string) => Promise<ItemPage<Row>>, current: () => boolean): Promise<ItemPage<Row> | undefined> {
  const rows = [...page.rows];
  let next = page.next;
  for (let i = 0; next && i < limit && current(); i++) {
    const result = await read(next);
    rows.push(...result.rows);
    next = result.next;
  }
  return current() ? { rows, next } : undefined;
}
