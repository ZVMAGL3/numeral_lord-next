// Generate only single-piece paths. Never construct the joint board family.
export function plainRoutes(space, base, powered) {
  if (!space.accepts(base) || base.turn.phase !== "action") throw Error("Expected core action state");
  const { env } = space, factors = [];
  let steps = 0;
  for (const unit of Object.values(base.units)) {
    if (unit.ownerId !== base.turn.currentPlayerId || !powered.has(unit.id) || unit.strength < 2
        || base.turn.exhaustedUnitIds.includes(unit.id)) continue;
    const paths = [];
    function grow(state, from, prefix) {
      if (state.turn.phase !== "action") return;
      for (const cmd of env.legal(state)) {
        if (cmd.type !== "move-unit" || cmd.unitId !== state.cells[from].unitId
            || state.cells[cmd.destinationId].terrainId !== "core/plain") continue;
        if (++steps > 20000) throw Error("Single-piece route budget exceeded");
        const cells = [...prefix, cmd.destinationId];
        paths.push({ cells });
        grow(env.step(state, cmd), cmd.destinationId, cells);
      }
    }
    grow(base, unit.cellId, []);
    if (paths.length) factors.push({ source: unit.cellId, paths });
  }
  return factors;
}

// One factor per powered origin. Each route lists distinct, initially vacant
// plain cells in travel order. The empty route is implicit.
function compile(factors) {
  const bits = new Map();
  return factors.map(({ paths }) => {
    const options = [{ mask: 0n, length: 0 }];
    let support = 0n;
    for (const { cells } of paths) {
      if (!cells.length || new Set(cells).size !== cells.length) {
        throw Error("Expected a nonempty simple route");
      }
      let mask = 0n;
      for (const cell of cells) {
        if (!bits.has(cell)) bits.set(cell, 1n << BigInt(bits.size));
        mask |= bits.get(cell);
      }
      support |= mask;
      options.push({ mask, length: cells.length });
    }
    return { options, support };
  });
}

function size(mask) {
  let n = 0;
  for (; mask; mask &= mask - 1n) n++;
  return n;
}

// Minimize the largest cut over all linear orders within a component.
function plan(rows, ids) {
  if (ids.length > 18) throw Error("Exact ordering budget exceeded");
  const full = (1 << ids.length) - 1;
  const union = [0n], width = [0], last = [];
  for (let s = 1; s <= full; s++) {
    const bit = s & -s;
    union.push(union[s ^ bit] | rows[ids[31 - Math.clz32(bit)]].support);
  }
  for (let s = 1; s <= full; s++) {
    let best = Infinity;
    for (let t = s; t; t &= t - 1) {
      const bit = t & -t;
      if (width[s ^ bit] < best) {
        best = width[s ^ bit];
        last[s] = bit;
      }
    }
    width.push(Math.max(best, size(union[s] & union[full ^ s])));
  }
  const order = [];
  for (let s = full; s; s ^= last[s]) order.push(ids[31 - Math.clz32(last[s])]);
  return { order: order.reverse(), width: width[full] };
}

function layout(rows) {
  const pending = new Set(rows.keys()), order = [];
  let width = 0;
  for (const start of pending) {
    const ids = [start];
    pending.delete(start);
    for (const i of ids) for (const j of pending) {
      if (rows[i].support & rows[j].support) {
        pending.delete(j);
        ids.push(j);
      }
    }
    const part = plan(rows, ids);
    order.push(...part.order);
    width = Math.max(width, part.width);
  }
  return { order, width };
}

export function countRoutes(factors, budget = 2_000_000) {
  const rows = compile(factors);
  const { order, width } = layout(rows);
  const suffix = Array(order.length + 1).fill(0n);
  for (let i = order.length - 1; i >= 0; i--) {
    suffix[i] = suffix[i + 1] | rows[order[i]].support;
  }
  const coefficients = new Map();
  function shuffle(a, b) {
    const k = Math.min(a, b), n = a + b;
    const key = n + "," + k;
    if (!coefficients.has(key)) {
      let c = 1n;
      for (let j = 1; j <= k; j++) c = c * BigInt(n - j + 1) / BigInt(j);
      coefficients.set(key, c);
    }
    return coefficients.get(key);
  }
  let layer = new Map([[0n, new Map([[0, { tuples: 1n, histories: 1n }]])]]);
  let peakMasks = 1, transitions = 0;
  for (const [i, id] of order.entries()) {
    const next = new Map();
    for (const [used, counts] of layer) {
      for (const { mask, length } of rows[id].options) {
        if (used & mask) continue;
        const remain = (used | mask) & suffix[i + 1];
        if (!next.has(remain)) next.set(remain, new Map());
        const bucket = next.get(remain);
        for (const [k, value] of counts) {
          if (++transitions > budget) throw Error("Route counting budget exceeded");
          const total = bucket.get(k + length) ?? { tuples: 0n, histories: 0n };
          total.tuples += value.tuples;
          total.histories += value.histories * shuffle(k, length);
          bucket.set(k + length, total);
        }
      }
    }
    layer = next;
    peakMasks = Math.max(peakMasks, layer.size);
  }
  return { order, width, peakMasks, transitions, counts: layer.get(0n) };
}
