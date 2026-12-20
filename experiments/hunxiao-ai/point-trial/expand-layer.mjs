// Consecutive IDs often belong to one allocation. Spread those IDs across
// buckets within a wave so insertion order cannot dominate early progress.
// Every bucket is drained, independently of the origin mask.
class Frontier {
  buckets = [];
  size = 0;
  merge(id, mask) {
    const key = id & 255;
    const bucket = this.buckets[key] ??= new Map();
    const prior = bucket.get(id);
    if (prior === undefined) this.size++;
    bucket.set(id, (prior ?? 0n) | mask);
  }
  *[Symbol.iterator]() {
    for (const bucket of this.buckets) if (bucket) yield* bucket;
  }
}

// Breadth first within one turn. Finish all same-side waves before
// opening the next turn, even when a pass reaches it much earlier.
// Masks describe provenance only. Neither scores nor commands set priorities.
export function* expandLayer(graph, rows, depth, record, discover) {
  let wave = new Frontier();
  let handoffs = new Frontier();
  function arrive(id, left, terminal, mask, target) {
    if (discover) discover(id, mask);
    if (!terminal && left > 0) {
      target.merge(id, mask);
      return;
    }
    for (let i = 0; mask; i++, mask >>= 1n) {
      if (mask & 1n) record(rows[i], id, terminal);
    }
  }

  for (const [i, row] of rows.entries()) {
    arrive(row.child.id, row.left, !!row.child.x.winner, 1n << BigInt(i),
      row.left === depth ? wave : handoffs);
  }
  for (let left = depth; left > 0; left--) {
    // A longer action sequence can add new origins to an earlier state.
    // Forward only those bits. Cached graph edges remain shared.
    const seen = new Map();
    while (wave.size) {
      const next = new Frontier();
      for (const [id, sources] of wave) {
        const prior = seen.get(id) ?? 0n;
        const delta = sources & ~prior;
        if (!delta) continue;
        seen.set(id, prior | delta);
        let first = !prior;
        for (const page of graph.pages(id)) {
          for (let i = 0; i < page.length; i += 2) {
            const tag = page[i + 1];
            arrive(page[i], left - Number(tag === 1), tag === 2, delta,
              tag === 1 ? handoffs : next);
          }
          yield first;
          first = false;
        }
      }
      wave = next;
    }
    wave = handoffs;
    handoffs = new Frontier();
    if (!wave.size) break;
  }
}
