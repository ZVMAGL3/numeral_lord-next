// Shared by the broad beam and its narrower continuations for one actor,
// one action phase and one fixed balance. Power follows from occupancy.
// The hash only selects a bucket. Always verify all three dynamic arrays.
function bucket(t) {
  let h = 0;
  for (let i = 0; i < t.a.length; i++)
    h = Math.imul(h ^ t.a[i], 16777619) + (t.spent[i] | t.counter[i] << 1);
  return h | 0;
}

function equal(a, b) {
  for (let i = 0; i < a.a.length; i++)
    if (a.a[i] !== b.a[i] || a.spent[i] !== b.spent[i] || a.counter[i] !== b.counter[i]) return false;
  return true;
}

export function actionGraph(sim, side) {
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
    step(t, move) {
      // Each ordered move belongs to a single immutable source board.
      if (move.next) {
        sim.stats.edgeHits++;
        return move.next;
      }
      const next = sim.apply(t, move.i, move.j);
      const key = bucket(next);
      const head = states.get(key);
      for (let entry = head; entry; entry = entry.other) {
        if (equal(next, entry.t)) {
          sim.stats.transpositions++;
          return move.next = entry.t;
        }
      }
      states.set(key, { t: next, other: head });
      return move.next = next;
    },
    score(t) {
      let value = values.get(t);
      if (value === undefined) {
        value = sim.evaluate(t, side) * side;
        values.set(t, value);
      } else sim.stats.scoreHits++;
      return value;
    }
  };
}
