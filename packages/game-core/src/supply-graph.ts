/** Breadth-first order is observable in power-loss events. The adapter
 * owns the queue and the visited marks (unit IDs or dense board indices).
 * claim must mark an eligible, previously unseen vertex before returning true. */
export function supplyComponent<K>(
  seed: K, queue: { [index: number]: K }, start: number,
  claim: (id: K) => boolean, adjacent: (id: K) => Iterable<K>, source: (id: K) => boolean
) {
  let end = start, anchored = false;
  if (claim(seed)) queue[end++] = seed;
  for (let h = start; h < end; h++) {
    const i = queue[h]!;
    if (source(i)) anchored = true;
    for (const j of adjacent(i)) if (claim(j)) queue[end++] = j;
  }
  return { end, anchored };
}
