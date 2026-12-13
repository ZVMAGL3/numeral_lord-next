import { features } from "./features.js";
import { predict } from "./predict.js";
import models from "./value.json";
import { getLegalIntents } from "@numeral-lord/game-core";
import { planner, aiIntentKey } from "./planner.js";
export { aiIntentKey };
function generate(t, sim, side, points, style) {
  const { a, p } = t, choices = [];
  sim.threats(t, side);
  const { base, exposure, pressure, risk, adj, land } = sim;
  const requests = new Map();
  // Estimate income hanging off a single tile by temporarily removing that tile.
  const near = (i) => adj[i].filter(k => p[k] && a[k] * side > 0);
  const networks = (i) => {
    const open = near(i), checked = new Set([i]);
    let total = 0;
    for (const j of open) {
      if (checked.has(j))
        continue;
      const todo = [j];
      checked.add(j);
      let linked = false;
      for (const k of todo) {
        if (base[k])
          linked = true;
        for (const next of near(k))
          if (!checked.has(next)) {
            checked.add(next);
            todo.push(next);
          }
      }
      if (!linked)
        total += todo.length;
    }
    return total;
  };
  for (const row of sim.routes(t)) {
    if (row.side !== side)
      continue;
    const { i, growth, hits, ports } = row;
    const old = side * a[i];
    let width = 0;
    const resistance = Math.max(exposure[i], pressure[i]);
    const severity = resistance > 0 ? networks(i) : 0;
    const link = base[i] ? 48 : 5.4 + Math.min(18, severity * 4.6);
    const danger = pressure[i] ? 1 : 0.58;
    // Plans buy an entire threshold. Paying part of a defense does not
    // prevent a capture. Likewise a unit needs enough to actually reach a target.
    const offers = [];
    function offer(count, value) { if (count > 0 && count <= points)
      offers.push({ i, count, value: value / count }); }
    if (old <= resistance) {
      offer(resistance + 1 - old, link * danger * style.def);
      if (base[i] && old < resistance && resistance + 1 - old > points)
        offer(resistance - old, link * 0.86);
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
    if (offers.length)
      requests.set(i, offers);
  }
  return requests;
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
  while (points && sim.valid(limit)) {
    const requests = generate(next, sim, side, points, profile);
    let pick = null, best = -1;
    for (const [i, entries] of requests) {
      for (const item of entries) {
        const value = item.value + (bias?.get(i) ?? 0) * 0.22;
        if (value > best) {
          best = value;
          pick = item;
        }
      }
    }
    if (!pick || sim.nodes + pick.count > limit)
      break;
    next = sim.charge(next, pick.i, side * pick.count);
    points -= pick.count;
    for (let k = 0; k < pick.count; k++)
      plan.push(pick.i);
  }
  return { t: sim.renew(next), plan };
}
function fingerprint(t) {
  let x = 0, y = 0;
  for (let i = 0; i < t.a.length; i++) {
    x = Math.imul(x + 31, 16777619) ^ t.a[i];
    y = Math.imul(y + 33, 73244475) ^ (t.spent[i] + t.counter[i] * 2);
  }
  return x + ',' + y;
}
function beamSearch(sim, t, side, limit, width, depth, rootFilter, order) {
  let top = { t, score: sim.evaluate(t, side) * side, moves: [] };
  let active = [top];
  const lines = [top], seen = new Set();
  for (let d = 0; d < depth && active.length && sim.valid(limit); d++) {
    const layer = [];
    for (let h = 0; h < active.length; h++) {
      const row = active[h];
      let moves = sim.actions(row.t, side);
      if (!d && rootFilter) {
        moves = moves.filter(m => rootFilter.has(m.code)).sort((a, b) => b.priority - a.priority + (order.get(b.code) ?? 0) - (order.get(a.code) ?? 0));
      }
      const count = Math.min(moves.length, d === 0 && rootFilter ? 50 : Math.min(14, Math.ceil((limit - sim.nodes) / (active.length - h))));
      for (let k = 0; k < count && sim.valid(limit); k++) {
        const m = moves[k], next = sim.apply(row.t, m.i, m.j), key = fingerprint(next);
        if (seen.has(key))
          continue;
        seen.add(key);
        const score = sim.evaluate(next, side) * side - 0.018 * (d + 1);
        const line = { t: next, score, moves: row.moves.concat(m.code) };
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
export function chooseAiIntent(state, terrains, units, conditions, options = {}) {
  const sim = planner(state, options);
  const { root, n, budget } = sim, actor = state.turn.currentPlayerId;
  const legal = getLegalIntents(state, terrains, units).filter(m => !options.allowedRootKeys || options.allowedRootKeys.has(aiIntentKey(m)));
  if (legal.length < 2)
    return legal[0];
  const intents = new Map(legal.map(m => [sim.code(m), m]));
  const hints = new Map(legal.map(m => [sim.code(m), options.rootHints?.get(aiIntentKey(m)) ?? 0]));
  const action = state.turn.phase === "action";
  const count = state.players[actor].reinforcementPoints;
  const pending = [];
  if (action) {
    const result = beamSearch(sim, root, 1, Math.floor(budget * 0.50), budget >= 1000 ? 7 : 4, 18, intents, hints);
    if (result.top.score > 900000)
      return intents.get(result.top.moves[0]);
    const distinct = new Set();
    for (const line of result.lines) {
      const key = line.moves[0] ?? -1;
      if (distinct.has(key) || line.score < result.top.score - 13)
        continue;
      pending.push({ line, key });
      distinct.add(key);
      if (pending.length >= (budget >= 1000 ? 5 : 3))
        break;
    }
  }
  else {
    for (let i = 0; i < profiles.length; i++)
      pending.push({ line: { t: root, score: 0 }, key: undefined });
  }
  const finalists = [], unique = new Set();
  for (let i = 0; i < pending.length; i++) {
    const { line, key } = pending[i];
    const bias = action ? undefined : new Map([...hints].map(([k, v]) => [Math.floor(k / n), v]));
    const alloc = allocate(line.t, sim, 1, count, action ? profiles[0] : profiles[i], budget, bias);
    if (!action && !alloc.plan.length)
      continue;
    const choice = key ?? alloc.plan[0] * (n + 1);
    const fp = fingerprint(alloc.t);
    if (unique.has(fp) || !intents.has(choice))
      continue;
    unique.add(fp);
    finalists.push({ t: alloc.t, choice, immediate: sim.evaluate(alloc.t, -1) });
  }
  if (finalists.length > 1 && budget - sim.nodes > finalists.length * 165 && state.turn.round <= 9) {
    const pick = turnTree(sim, finalists, hints, budget);
    if (pick != null)
      return intents.get(pick);
  }
  let best = -Infinity, selected;
  const decisions = [];
  for (let i = 0; i < finalists.length; i++) {
    const { t, choice, immediate } = finalists[i];
    const cap = sim.nodes + Math.floor((budget - sim.nodes) / (finalists.length - i));
    const limit = sim.nodes + Math.floor((cap - sim.nodes) * 0.78);
    const reply = beamSearch(sim, t, -1, limit, budget >= 1000 ? 3 : 2, 14).top;
    const response = sim.evaluate(reply.t, -1);
    const next = beamSearch(sim, sim.renew(reply.t), 1, cap, 1, 5).top;
    const score = Math.abs(response) > 900000 ? response : 0.28 * immediate + 0.51 * response + 0.21 * Math.min(response + 26, next.score) + (hints.get(choice) ?? 0) * 0.12;
    decisions.push({ intent: intents.get(choice), score });
    if (score > best) {
      best = score;
      selected = choice;
    }
  }
  options.inspect?.(decisions, sim.nodes);
  return intents.get(selected) ?? legal[0];
}
// Each edge represents a whole action plan plus a reinforcement allocation.
// Values are always stored in the root team's perspective.
function turnTree(sim, finalists, hints, budget) {
  const node = (t, side, prior, choice) => ({ t, side, prior, choice, sum: 0, n: 0, kids: null });
  const root = node(null, 1, 1, null);
  function normalize(kids) {
    const max = Math.max(...kids.map(c => c.prior));
    let total = 0;
    for (const c of kids)
      total += (c.prior = Math.exp(Math.max(-6, (c.prior - max) / 9)));
    for (const c of kids)
      c.prior /= total;
    return kids;
  }
  root.kids = normalize(finalists.map(f => node(f.t, -1, f.immediate + (hints.get(f.choice) ?? 0), f.choice)));
  function expand(c) {
    const { t, side } = c;
    let income = 0;
    for (let i = 0; i < t.a.length; i++)
      if (t.a[i] * side > 0)
        income += t.p[i];
    const cap = Math.min(budget, sim.nodes + 110 + income * 2);
    const { lines } = beamSearch(sim, t, side, cap - 2 * income, 2, 10);
    const group = [], seen = new Set();
    for (const line of lines) {
      if (!sim.valid(cap) || group.length >= 2)
        break;
      const k = line.moves[0] ?? -1;
      if (seen.has(k))
        continue;
      seen.add(k);
      const alloc = allocate(line.t, sim, side, income, profiles[0], cap);
      if (alloc.plan.length !== income)
        continue;
      group.push(node(alloc.t, -side, sim.evaluate(alloc.t, -side) * side, k));
    }
    return normalize(group);
  }
  for (let pass = 0; pass < 32 && sim.valid(budget); pass++) {
    let c = root;
    const path = [root];
    for (let depth = 0; depth < 4; depth++) {
      if (!c.kids || !c.kids.length)
        break;
      let best = -Infinity, pick;
      for (const child of c.kids) {
        const q = child.n ? c.side * child.sum / child.n : 0;
        const val = !child.n ? 10 + child.prior : q + 1.15 * child.prior * Math.sqrt(1 + c.n) / (1 + child.n);
        if (val > best) {
          best = val;
          pick = child;
        }
      }
      c = pick;
      path.push(c);
    }
    let raw = sim.evaluate(c.t, c.side);
    if (!c.kids && path.length < 5 && Math.abs(raw) < 900000) {
      c.kids = expand(c);
      if (c.kids.length) {
        c = c.kids[0];
        path.push(c);
        raw = sim.evaluate(c.t, c.side);
      }
    }
    const v = Math.abs(raw) > 900000 ? Math.sign(raw) :
      0.72 * Math.tanh(raw / 55) + 0.28 * c.side * (2 * predict(models, features(sim, c.t, c.side)) - 1);
    for (const k of path) {
      k.n++;
      k.sum += v;
    }
  }
  if (root.kids.some(k => !k.n))
    return null;
  return root.kids.sort((a, b) => b.n - a.n || b.sum / b.n - a.sum / a.n)[0].choice;
}
