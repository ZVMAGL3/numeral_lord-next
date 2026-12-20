// Shared by the broad beam and its narrower continuations for one actor,
// one action phase and one fixed balance. Power follows from occupancy.
// The hash only selects a bucket. Always verify all three dynamic arrays.
function bucket(t, side) {
  let h = 0, diff = 0;
  for (let i = 0; i < t.a.length; i++) {
    diff += t.a[i] + Math.sign(t.a[i]) * t.p[i];
    h = Math.imul(h ^ t.a[i], 16777619) + (t.spent[i] | t.counter[i] << 1);
  }
  t.swing = side * diff;
  return h | 0;
}

function equal(a, b) {
  for (let i = 0; i < a.a.length; i++)
    if (a.a[i] !== b.a[i] || a.spent[i] !== b.spent[i] || a.counter[i] !== b.counter[i]) return false;
  return true;
}

export function actionGraph(sim, side, pool = []) {
  // One arena per search. A slot belongs to its graph until the caller
  // copies the surviving handoffs. Discarded siblings never reach the tree.
  let used = 0;
  // Only commute two moves from distinct powered sources into distinct
  // empty plains. Both retain their sources, add supply monotonically and
  // leave enemy anchors unchanged. Require an already explored reverse path.
  function reverse(parent, code, move) {
    const i = Math.floor(code / sim.n), j = code % sim.n;
    if (!parent.p[i] || !parent.p[move.i] || i === move.i || j === move.j ||
        parent.a[j] || parent.a[move.j] || !sim.land[j] || sim.base[j] ||
        !sim.land[move.j] || sim.base[move.j]) return;
    const sibling = expanded.get(parent)?.find(m => m.code === move.code)?.next;
    if (sibling) return expanded.get(sibling)?.find(m => m.code === code)?.next;
  }
  const states = new Map(), expanded = new WeakMap(), values = new WeakMap();
  return {
    moves(t) {
      let row = expanded.get(t);
      if (!row) {
        row = sim.actions(t, side);
        expanded.set(t, row);
      }
      return row;
    },
    step(t, move, parent, code) {
      // Each ordered move belongs to a single immutable source board.
      if (move.next) {
        sim.stats.edgeHits++;
        return move.next;
      }
      if (parent && !t.a[move.j]) {
        const existing = reverse(parent, code, move);
        if (existing) {
          sim.commuted();
          return move.next = existing;
        }
      }
      const out = pool[used] ??= { a: new Int32Array(sim.n), p: new Uint8Array(sim.n),
        spent: new Uint8Array(sim.n), counter: new Uint8Array(sim.n), swing: 0 };
      const next = sim.apply(t, move.i, move.j, out);
      const key = bucket(next, side);
      const head = states.get(key);
      for (let entry = head; entry; entry = entry.other) {
        if (equal(next, entry.t)) {
          sim.stats.transpositions++;
          return move.next = entry.t;
        }
      }
      used++;
      states.set(key, { t: next, other: head });
      return move.next = next;
    },
    score(t) {
      let value = values.get(t);
      if (value === undefined) {
        value = sim.pointsOnly && t.swing !== undefined && sim.alive(t)
          ? t.swing : sim.evaluate(t, side) * side;
        values.set(t, value);
      } else sim.stats.scoreHits++;
      return value;
    }
  };
}
