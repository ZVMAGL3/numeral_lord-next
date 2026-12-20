// Breadth first within one turn. Finish all same-side waves before
// opening the next turn, even when a pass reaches it much earlier.
// Masks describe provenance only. Neither scores nor commands set priorities.
export function* expandLayer(graph, rows, depth, record) {
  let wave = new Map();
  let handoffs = new Map();
  const merge = (map, id, mask) => map.set(id, (map.get(id) ?? 0n) | mask);
  function arrive(id, left, terminal, mask, target) {
    if (!terminal && left > 0) {
      merge(target, id, mask);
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
      const next = new Map();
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
    handoffs = new Map();
    if (!wave.size) break;
  }
}
