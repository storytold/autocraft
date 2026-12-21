// An expired snooze changes the Items results without a server change event.
let latestExpiry = "";
const listeners = new Set<() => void>();

export function recordSnoozeExpiry(at: string): void {
  if (at <= latestExpiry) return;
  latestExpiry = at;
  listeners.forEach((notify) => notify());
}

export const itemsSnoozeExpiry = () => latestExpiry;

export function subscribeItemsSnoozeExpiry(notify: () => void): () => void {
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
