// One decision owns its scratch storage. Turn expansion is sequential:
// action snapshots are borrowed until beginGraph, handoffs own their data.
// Rules and supply propagation remain in game-core.
export function turnMachine(board, stats, options) {
  const { n } = board;
  const pool = [], replies = new WeakMap();
  let purchases = new WeakMap(), nodes = 0;
  const deadline = performance.now() + (options.maxTimeMs ?? Infinity);
  Object.assign(stats, { actionsApplied: 0, purchasePoints: 0, purchaseBatches: 0,
    tacticalEdges: 0, commutations: 0, handoffs: 0, terminalSnapshots: 0, graphs: 0 });
  function valid(limit) { return nodes < limit && performance.now() < deadline; }
  function beginGraph() {
    purchases = new WeakMap();
    stats.graphs++;
    return pool;
  }
  function slot(index) {
    if (pool[index]) return pool[index];
    // A single 7-byte-per-cell block permits one bulk copy for descendants.
    return pool[index] = board.allocate();
  }
  function apply(t, i, j, out) {
    nodes++;
    stats.actionsApplied++;
    if (!out) return board.apply(t, i, j);
    replies.delete(out);
    return board.applyInto(t, i, j, out);
  }
  function charge(t, i, add = 1) {
    let row = purchases.get(t);
    if (!row) purchases.set(t, row = new Map());
    const key = add * n + i;
    const cached = row.get(key);
    if (cached) {
      stats.chargeHits += Math.abs(add);
      return cached;
    }
    nodes += Math.abs(add);
    stats.purchasePoints += Math.abs(add);
    stats.purchaseBatches++;
    const after = board.charge(t, i, add);
    row.set(key, after);
    return after;
  }
  // Search only proposes full-spend turns. Reject partial paths, including
  // interrupted batches, before clearing turn-local counters.
  function reinforce(t, side, funds, plan, limit) {
    if (plan.length !== funds) return;
    for (const i of plan) if (!(side * t.a[i] > 0 && t.p[i])) throw new RangeError("Illegal purchase");
    let next = t;
    for (let k = 0; k < funds;) {
      let end = k + 1;
      while (end < funds && plan[end] === plan[k]) end++;
      if (!valid(limit) || nodes + end - k > limit) return;
      next = charge(next, plan[k], side * (end - k));
      k = end;
    }
    const paths = replies.get(t);
    if (paths) replies.set(next, paths);
    return next;
  }
  // Ephemeral expansion context. Siblings branch from the same phase;
  // the resulting positions are independent of this mutable context.
  function start(t, side, funds, action) {
    return { t, side, funds, phase: action ? "action" : "reinforcement" };
  }
  function stop(turn) {
    turn.phase = "reinforcement";
  }
  function finish(turn, t) {
    if (turn.phase !== "action") throw new Error("Elimination outside action phase");
    return persist(t, true);
  }
  function handoff(turn, t, spent) {
    if (turn.phase !== "reinforcement" || turn.funds !== spent)
      throw new Error("Incomplete turn");
    return persist(t, false);
  }
  function persist(t, terminal) {
    const copy = { a: t.a.slice(), p: t.p.slice(),
      spent: terminal ? t.spent.slice() : new Uint8Array(n),
      counter: terminal ? t.counter.slice() : new Uint8Array(n) };
    if (terminal) stats.terminalSnapshots++;
    else stats.handoffs++;
    const paths = replies.get(t);
    if (paths) replies.set(copy, paths);
    return copy;
  }
  function successor(plan, side, reserve = 0) {
    const { t, winner } = plan;
    let funds = reserve, total = 0, diff = 0;
    for (let i = 0; i < n; i++) {
      const v = t.a[i];
      if (v * side < 0) funds += t.p[i];
      total += Math.abs(v);
      diff += v;
    }
    return { t, side: winner ? side : -side, phase: winner ? "finished" : "action",
      funds: winner ? 0 : funds, winner, points: total ? diff / total : 0 };
  }
  return { beginGraph, slot, apply, charge, reinforce, start, stop, finish, handoff, successor, replies, valid,
    commuted() { nodes++; stats.commutations++; },
    tactical(count) { nodes += count; stats.tacticalEdges += count; },
    get nodes() { return nodes; },
    metrics() { return { ...stats, poolSlots: pool.length, poolBytes: pool.length * n * 7 }; }
  };
}
