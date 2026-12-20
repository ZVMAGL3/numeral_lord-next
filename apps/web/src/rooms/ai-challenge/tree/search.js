import { actionGraph } from "./action-graph.js";
import { allocations } from "./allocations.js";

function allocate(t, sim, side, points, rank, limit, count, guardLimit) {
  const options = allocations(sim, t, side, points, limit, count, guardLimit);
  const plan = options[rank] ?? [];
  let next = t;
  for (let k = 0; k < plan.length;) {
    let end = k + 1;
    while (end < plan.length && plan[end] === plan[k]) end++;
    if (!sim.valid(limit) || sim.nodes + end - k > limit) return { t, plan: [] };
    next = sim.charge(next, plan[k], side * (end - k));
    k = end;
  }
  next = sim.renew(next);
  const paths = sim.replies.get(t);
  if (paths) sim.replies.set(next, paths);
  return { t: next, plan };
}

function beamSearch(sim, t, side, limit, width, depth, rootFilter, order, graph = actionGraph(sim, side)) {
  // One parent link per branch. Do not copy complete paths for states
  // that will be discarded at the end of the layer.
  const materialize = line => {
    if (line.path) return line.path;
    const moves = [];
    for (let node = line; node.parent; node = node.parent) moves.push(node.code);
    return line.path = { t: line.t, score: line.score, moves: moves.reverse() };
  };
  let top = { t, score: graph.score(t) };
  let active = [top];
  const lines = [top], seen = new Set();
  for (let d = 0; d < depth && active.length && sim.valid(limit); d++) {
    const layer = [];
    for (let h = 0; h < active.length; h++) {
      const row = active[h];
      let moves = graph.moves(row.t);
      if (!d && rootFilter) {
        moves = moves.filter(m => rootFilter.has(m.code)).sort((a, b) => (order.get(b.code) ?? 0) - (order.get(a.code) ?? 0));
      }
      const count = Math.min(moves.length, Math.ceil((limit - sim.nodes) / (active.length - h)));
      for (let k = 0; k < count && sim.valid(limit); k++) {
        const m = moves[k], next = graph.step(row.t, m, row.parent?.t, row.code);
        if (seen.has(next))
          continue;
        seen.add(next);
        const score = graph.score(next);
        const line = { t: next, score, parent: row, code: m.code };
        if (score === -Infinity) continue;
        if (score > top.score)
          top = line;
        if (score === Infinity)
          return { top: materialize(top), lines: [materialize(top)] };
        layer.push(line);
      }
    }
    layer.sort((a, b) => b.score - a.score);
    active = layer.slice(0, width);
    lines.push(...active);
  }
  return { top: materialize(top), lines: lines.sort((a, b) => b.score - a.score).map(materialize) };
}
// Generate complete turns. The caller compares them after opponent play.
// An incomplete allocation at the deadline must not look like a handoff.
export function plans(sim, t, side, funds, limit, width, root, capacity = width * 2) {
  const action = root?.action ?? true;
  const candidates = [], seen = new Set();
  const reserve = Math.min(Math.floor((limit - sim.nodes) / 2), funds * width * 2);
  // Finish a promising prefix even when the wide beam runs out of
  // budget. Otherwise a truncated layer implicitly passes with armies idle.
  const finishLimit = limit - reserve;
  if (action) {
    const win = sim.finish(t, side, sim.nodes + Math.floor((finishLimit - sim.nodes) / 5));
    if (win && (!root || root.moves.has(win[0]))) {
      let after = t;
      for (const code of win) after = sim.apply(after, Math.floor(code / sim.n), code % sim.n);
      return [{ t: after, first: win[0], moves: win, buys: [], winner: side }];
    }
  }
  const graph = actionGraph(sim, side, sim.beginGraph());
  const lines = action
    ? beamSearch(sim, t, side, Math.floor(sim.nodes + (finishLimit - sim.nodes) * 0.65), width, sim.n, root?.moves, root?.hints, graph).lines
    : [{ t, score: 0, moves: [] }];
  // Replay the opponent's discovered combinations on this actual purchase.
  // Stop on an earlier capture. Share edges and values with the normal beam.
  if (!root && sim.replies.has(t)) {
    for (const { target, moves } of sim.replies.get(t)) {
      let after = t;
      for (let k = 0; k < moves.length && sim.valid(finishLimit); k++) {
        const edge = graph.moves(after).find(m => m.code === moves[k]);
        if (!edge) break;
        after = graph.step(after, edge);
        if (side * after.a[target] >= 0 || k + 1 === moves.length) {
          lines.push({ t: after, score: graph.score(after), moves: moves.slice(0, k + 1) });
          break;
        }
      }
    }
    lines.sort((a, b) => b.score - a.score);
  }
  // Pooled snapshots expire on the next expansion. Keep only handoffs
  // and their tactical witnesses in the persistent cross-turn graph.
  function persist(t) {
    const copy = { a: t.a.slice(), p: t.p.slice(), spent: t.spent.slice(), counter: t.counter.slice() };
    const paths = sim.replies.get(t);
    if (paths) sim.replies.set(copy, paths);
    return copy;
  }
  const distinct = new Map();
  for (const line of lines) {
    const first = line.moves[0] ?? -1;
    if (action && root && !root.moves.has(first)) continue;
    if (line.score === Infinity) return [{ t: persist(line.t), first, moves: line.moves, buys: [], winner: side }];
    if (!distinct.has(first)) distinct.set(first, line);
    if (distinct.size === width) break;
  }
  // A useful prefix can lead to more than one attack sequence. Keep a
  // bounded second continuation per opening, even before allocation.
  const extended = new Set();
  if (action) for (const line of lines) {
    const first = line.moves[0];
    const best = distinct.get(first);
    if (!best || extended.has(first) || best.moves[1] === line.moves[1]) continue;
    distinct.set(line, line);
    extended.add(first);
    if (extended.size >= 2) break;
  }
  if (action) {
    let left = distinct.size;
    for (const [key, line] of distinct) {
      const cap = sim.nodes + Math.floor((finishLimit - sim.nodes) / left--);
      if (!line.moves.length || !sim.valid(cap)) continue;
      const tail = beamSearch(sim, line.t, side, cap, 1, sim.n, undefined, undefined, graph).top;
      const moves = line.moves.concat(tail.moves);
      if (tail.score === Infinity) return [{ t: persist(tail.t), first: moves[0], moves, buys: [], winner: side }];
      distinct.set(key, { t: tail.t, moves });
    }
  }
  function add(board, first, moves, buys) {
    if (root && !root.moves.has(first)) return;
    const key = board.a.join(",");
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ t: persist(board), first, moves, buys, winner: 0 });
  }
  // Interleave independent action lines before spending the remaining
  // budget on the next best allocations for each line.
  // A common suffix can leave several prefixes at the same position.
  // The handoff clears fatigue and counters, so purchase only once.
  const unique = new Map();
  for (const line of distinct.values()) {
    const key = line.t.a.join(",");
    if (!unique.has(key)) unique.set(key, line);
    else sim.stats.mergedPurchases++;
  }
  const count = Math.ceil(capacity / Math.max(1, unique.size));
  // Share tactical work across lines, reserving at least one purchase per line.
  const guardShare = Math.max(0, Math.floor((limit - sim.nodes) / Math.max(1, unique.size)) - funds);
  for (let rank = 0; rank < count; rank++) {
    let any = false;
    for (const line of unique.values()) {
      if (candidates.length >= capacity || !sim.valid(limit)) return candidates;
      const { t: next, plan } = allocate(line.t, sim, side, funds, rank, limit, count, sim.nodes + guardShare);
      if (plan.length !== funds) continue;
      any = true;
      if (!action && plan.length) plan.sort((a, b) =>
        (root.hints.get(b * (sim.n + 1)) ?? 0) - (root.hints.get(a * (sim.n + 1)) ?? 0));
      add(next, action ? line.moves[0] ?? -1 : plan.length ? plan[0] * (sim.n + 1) : -1, line.moves, plan);
    }
    if (!funds || !any) break;
  }
  return candidates;
}
