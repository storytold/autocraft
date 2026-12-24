// The order of a closed car's PRs and its split into stacked layers: a red-main PR first and alone, then the queue's rank, clean PRs
// before resolved ones, and each risky PR alone on top, so a failure holds back as few PRs as possible. Pure.
import type { CloseOn, Waiting } from "./types.ts";

/** The PRs that are neither red-main nor risky split into layers once they number more than this many layer targets. */
export const SPLIT_OVER = 1.5;

/** `items` cut into `m` consecutive parts whose sizes differ by at most one, the larger ones first; no empty part. */
function evenParts<T>(items: readonly T[], m: number): T[][] {
  const parts = Math.max(1, Math.min(m, items.length));
  const base = Math.floor(items.length / parts), extra = items.length % parts;
  const out: T[][] = [];
  let at = 0;
  for (let i = 0; i < parts; i++) {
    const size = base + (i < extra ? 1 : 0);
    out.push(items.slice(at, at + size));
    at += size;
  }
  return out.filter((p) => p.length > 0);
}

/** A PR that rides in a car of its own on top of the train: it has reasons (risk.ts), and is no red-main PR, which rides alone anyway. */
export const ridesAlone = (w: Waiting): boolean => w.redMain === null && !!w.alone?.length;

/** `items` cut into `m` parts as evenParts does, but with at most `max` in the first when there is a second to take the rest. */
function cappedParts<T>(items: readonly T[], m: number, max: number): T[][] {
  const even = evenParts(items, m);
  return even.length > 1 && even[0]!.length > max ? [items.slice(0, max), ...evenParts(items.slice(max), m - 1)] : even;
}

/** Whether `others` (no red-main or risky PR) are too many for one layer. Resolved PRs stay together, so only clean ones can be cut off. */
const tooMany = (others: readonly Waiting[], layer: number): boolean => others.length > SPLIT_OVER * layer && others.some((w) => w.resolution === null);

/**
 * The layers of a closed car, bottom first, each non-empty. A red-main PR is a layer of its own at the bottom. A risky PR (`alone`)
 * is a layer of its own above the others, in rank order, so its failure holds back no other PR. The slots are handed out walking the
 * rank order: the other PRs take one at the first of them, each risky PR one, until the free slots run out.
 *
 * More than 1.5 × `layer` other PRs need a second slot, so that one failure among them does not restart them all. With 3 or more
 * slots after the red-main layer and none left over, the lowest-ranked risky PR gives up its slot for it, so the highest-ranked one
 * always keeps one. Their bottom layer then holds at most `layer` PRs. A close on the hold limit, and a rebuild, put all the rest in
 * one layer above it: two CI runs, whatever the number of PRs. A close on quiet time splits them evenly into as many layers of about
 * `layer` PRs as there are slots left. Resolved PRs all go into the last of these layers. `atLeast` (a rebuild with that many
 * integration PRs to reuse) splits the other PRs into enough layers that the layers number at least that many, within the slots and
 * one PR per layer.
 *
 * PRs that do not fit (a red-main layer took the only free slot, a second red-main PR, PRs past the last slot) are left out and stay
 * in the queue for the next car.
 */
export function orderLayers(waiting: readonly Waiting[], o: { on: CloseOn; layer: number; freeSlots: number; atLeast?: number }): Waiting[][] {
  const layer = Math.max(1, o.layer);
  const red = waiting.find((w) => w.redMain !== null);
  const layers: Waiting[][] = red ? [[red]] : [];
  const rest = waiting.filter((w) => w.redMain === null);
  const slots = Math.max(1, o.freeSlots) - layers.length;
  if (!rest.length || slots < 1) return layers;
  let left = slots;
  const alone: Waiting[] = [];
  let packs = false;
  for (const w of rest) {
    if (left < 1) break;
    if (ridesAlone(w)) { alone.push(w); left--; }
    else if (!packs) { packs = true; left--; }
  }
  const others = packs ? rest.filter((w) => !ridesAlone(w)) : [];
  if (slots >= 3 && left < 1 && tooMany(others, layer)) { alone.pop(); left++; }
  const want = (o.atLeast ?? 0) - layers.length - alone.length;
  return [...layers, ...splitLayers(others, o.on, layer, left + 1, want), ...alone.map((w) => [w])];
}

/**
 * `others` (no red-main or risky PR) in at most `room` layers, the bottom one of at most `layer` PRs when they are too many for one:
 * clean PRs before resolved ones, in two layers on a hold close, in more on a quiet one, or in at least `want` layers.
 */
function splitLayers(others: readonly Waiting[], on: CloseOn, layer: number, room: number, want: number): Waiting[][] {
  if (!others.length) return [];
  const clean = others.filter((w) => w.resolution === null);
  const resolved = others.filter((w) => w.resolution !== null);
  const split = !tooMany(others, layer) ? 1 : on === "hold" ? 2 : Math.ceil(others.length / layer);
  const m = Math.min(room, Math.max(split, want));
  if (m <= 1) return [[...clean, ...resolved]];
  const parts = cappedParts([...clean, ...resolved], m, layer);
  // Resolved PRs build on the tip of the clean layers: when they overflow the last part, they take the last layer alone.
  if (resolved.length <= parts[parts.length - 1]!.length) return parts;
  return [...(clean.length ? cappedParts(clean, m - 1, layer) : []), resolved];
}
