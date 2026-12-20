import { actionGraph } from "./action-graph.js";
// Other stacks' purchases cannot change a row's threats or targets.
// Generate its thresholds once per strength. Affordability is checked at pick time.
function offersFor(t, base, side, points, style, row, { cuts, exposure, pressure }) {
  const { a, p } = t;
  const { i, growth, hits, ports } = row;
  const old = side * a[i];
  let width = 0;
  const resistance = Math.max(exposure[i], pressure[i]);
  const severity = cuts[i];
  const link = base[i] ? 48 : 5.4 + Math.min(18, severity * 4.6);
  const danger = pressure[i] ? 1 : 0.58;
  // Plans buy an entire threshold. Paying part of a defense does not
  // prevent a capture. Likewise a unit needs enough to actually reach a target.
  const offers = [];
  function offer(count, value, exact = false) { if (count > 0 && count <= points)
    offers.push({ i, count, value: value / count, exact }); }
  if (old <= resistance) {
    offer(resistance + 1 - old, link * danger * style.def);
    if (base[i] && old < resistance)
      offer(resistance - old, link * 0.86, true);
    if (pressure[i] && old <= pressure[i] && pressure[i] < resistance)
      offer(pressure[i] + 1 - old, link * 0.9);
  }
  const horizon = Math.min(6, points);
  for (const { j, cost, distance } of hits)
    if (base[j]) {
      const capture = -side * a[j] + cost + 1 - old;
      if (capture > 0 && capture <= points)
        offer(capture, 36 * style.hit / (0.8 + distance * 0.2));
    }
  for (let x = 1; x <= horizon; x++) {
    const strength = old + x;
    const depth = strength - 1;
    let gain = 0;
    for (const { j, cost } of growth) {
      if (cost !== depth)
        continue;
      const safe = exposure[j] === 0 ? 1 : 0.32;
      gain = Math.max(gain, (base[j] ? 16 : 3.4) * safe / (1 + depth * 0.08));
      if (x === 1)
        width++;
    }
    let attack = 0;
    for (const { j, cost, distance } of hits) {
      const required = -side * a[j] + cost;
      const value = (base[j] ? 26 : p[j] ? 6 : 2) / (1 + 0.14 * (distance - 1));
      if (strength === required)
        attack = Math.max(attack, value * 0.74);
      if (strength === required + 1)
        attack = Math.max(attack, value * 0.92);
      if (strength > required + 1)
        attack = Math.max(attack, 1.42);
    }
    let advance = 0;
    for (const { cost } of ports)
      if (cost === depth)
        advance = 2.7;
    const w = gain * style.grow;
    const combat = attack * style.hit;
    const bonus = x === 1 ? Math.min(3, width) * 0.22 : 0;
    const soft = old <= resistance && strength <= resistance ? 0.38 : 1;
    offer(x, soft * (Math.max(combat, w + advance) + 0.26 * Math.min(w, combat) + bonus + 0.3));
  }
  return offers;
}
const profiles = [
  { grow: 1.05, hit: 1, def: 1 },
  { grow: 2.1, hit: 0.56, def: 0.64 },
  { grow: 0.65, hit: 1.8, def: 0.78 },
  { grow: 0.85, hit: 0.7, def: 2.2 },
  { grow: 1.25, hit: 1.25, def: 1.1 }
];
function allocate(t, sim, side, points, profile, limit, bias) {
  const plan = [];
  let next = t;
  if (!points || !sim.valid(limit))
    return { t: sim.renew(t), plan };
  // Buying changes friendly strengths only. Routes, enemy pressure and
  // the supply graph stay fixed for this entire allocation.
  const context = sim.deployment(t, side);
  const rows = context.routes;
  const offers = [];
  const initial = points;
  while (points && sim.valid(limit)) {
    let pick = null, best = -1;
    for (const row of rows) {
      const { i } = row;
      const entries = offers[i] ??= offersFor(next, sim.base, side, initial, profile, row, context);
      const bonus = (bias?.get(i) ?? 0) * 0.22;
      for (const item of entries) {
        if (item.count > points || (item.exact && item.count !== points)) continue;
        const value = item.value + bonus;
        if (value > best) {
          best = value;
          pick = item;
        }
      }
    }
    if (!pick || sim.nodes + pick.count > limit)
      break;
    next = sim.charge(next, pick.i, side * pick.count);
    offers[pick.i] = undefined;
    points -= pick.count;
    for (let k = 0; k < pick.count; k++)
      plan.push(pick.i);
  }
  return { t: sim.renew(next), plan };
}
function beamSearch(sim, t, side, limit, width, depth, rootFilter, order, graph = actionGraph(sim, side)) {
  let top = { t, score: graph.score(t), moves: [] };
  let active = [top];
  const lines = [top], seen = new Set();
  for (let d = 0; d < depth && active.length && sim.valid(limit); d++) {
    const layer = [];
    for (let h = 0; h < active.length; h++) {
      const row = active[h];
      let moves = graph.moves(row.t);
      if (!d && rootFilter) {
        moves = moves.filter(m => rootFilter.has(m.code)).sort((a, b) => b.priority - a.priority + (order.get(b.code) ?? 0) - (order.get(a.code) ?? 0));
      }
      const count = Math.min(moves.length, d === 0 && rootFilter ? 50 : Math.min(14, Math.ceil((limit - sim.nodes) / (active.length - h))));
      for (let k = 0; k < count && sim.valid(limit); k++) {
        const m = moves[k], next = graph.step(row.t, m);
        if (seen.has(next))
          continue;
        seen.add(next);
        const score = graph.score(next) - 0.018 * (d + 1);
        const line = { t: next, score, moves: row.moves.concat(m.code) };
        if (score < -900000) continue;
        if (score > top.score)
          top = line;
        if (score > 900000)
          return { top, lines: [top] };
        layer.push(line);
      }
    }
    layer.sort((a, b) => b.score - a.score);
    active = layer.slice(0, width);
    lines.push(...active);
  }
  return { top, lines: lines.sort((a, b) => b.score - a.score) };
}
// Generate complete turns. The caller compares them after opponent play.
// An incomplete allocation at the deadline must not look like a handoff.
export function plans(sim, t, side, funds, limit, width, root) {
  const action = root?.action ?? true;
  const candidates = [], seen = new Set();
  const reserve = Math.min(Math.floor((limit - sim.nodes) / 2), funds * width * 2);
  // Finish a promising prefix even when the wide beam runs out of
  // budget. Otherwise a truncated layer implicitly passes with armies idle.
  const finishLimit = limit - reserve;
  const graph = actionGraph(sim, side);
  const lines = action
    ? beamSearch(sim, t, side, Math.floor(sim.nodes + (finishLimit - sim.nodes) * 0.65), width, root ? 24 : 12, root?.moves, root?.hints, graph).lines
    : [{ t, score: 0, moves: [] }];
  const distinct = new Map();
  for (const line of lines) {
    const first = line.moves[0] ?? -1;
    if (action && root && !root.moves.has(first)) continue;
    if (line.score > 900000) return [{ t: line.t, first, moves: line.moves, buys: [], winner: side }];
    if (!distinct.has(first)) distinct.set(first, line);
    if (distinct.size === width) break;
  }
  // A useful prefix can lead to more than one attack sequence. Keep a
  // bounded second continuation per opening, even before allocation.
  const extended = new Set();
  if (action && root) for (const line of lines) {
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
      const tail = beamSearch(sim, line.t, side, cap, 1, 24, undefined, undefined, graph).top;
      const moves = line.moves.concat(tail.moves);
      if (tail.score > 900000) return [{ t: tail.t, first: moves[0], moves, buys: [], winner: side }];
      distinct.set(key, { t: tail.t, moves });
    }
  }
  const bias = !action ? new Map([...root.hints].map(([k, v]) => [Math.floor(k / sim.n), v])) : undefined;
  function add(board, first, moves, buys) {
    if (root && !root.moves.has(first)) return;
    const key = board.a.join(",");
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ t: board, first, moves, buys, winner: 0 });
  }
  // Compare different deployments even when the action sequence is identical.
  for (const style of profiles) {
    for (const [key, line] of distinct) {
      if (candidates.length >= width * 2 || !sim.valid(limit)) return candidates;
      const { t: next, plan } = allocate(line.t, sim, side, funds, style, limit, bias);
      if (plan.length !== funds) continue;
      add(next, action ? line.moves[0] ?? -1 : plan.length ? plan[0] * (sim.n + 1) : -1, line.moves, plan);
    }
    if (!funds) break;
  }
  // Include first purchases missed by all greedy profiles, including saving a
  // threatened anchor. Search decides whether the investment pays off.
  if (!action && funds) {
    const keys = [...root.moves.keys()].filter(k => k >= 0);
    keys.sort((a, b) => root.hints.get(b) - root.hints.get(a));
    for (const first of keys) {
      if (!sim.valid(limit) || candidates.length >= width * 2) break;
      if (candidates.some(c => c.first === first)) continue;
      const board = sim.charge(t, first / (sim.n + 1), side);
      const alloc = allocate(board, sim, side, funds - 1, profiles[0], limit);
      if (alloc.plan.length === funds - 1) add(alloc.t, first, [], [first / (sim.n + 1), ...alloc.plan]);
    }
  }
  return candidates;
}
