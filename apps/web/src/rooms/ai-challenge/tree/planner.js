// Hunxiao planner for the standard two-seat, one-step roamer rules.
// Signed stacks are relative to the root actor. Only the shared game engine
// advances the actual match. A hypothetical turn has fresh per-cell counters.
import { getHexNeighbours, toCellId } from "@numeral-lord/game-core";
import { aiIntentKey } from "../search.js";
export { aiIntentKey };
export function planner(state, options = {}) {
  const me = state.turn.currentPlayerId, allies = state.players[me].teamId;
  const cells = Object.values(state.cells), n = cells.length;
  const idx = new Map(cells.map((c, i) => [c.id, i]));
  const base = cells.map(c => c.terrainId === "core/stronghold"), sea = cells.map(c => c.terrainId === "core/ocean");
  const land = cells.map((c, i) => c.terrainId === "core/plain" || base[i]);
  const playable = cells.map((c, i) => land[i] || sea[i]);
  const adj = cells.map(c => getHexNeighbours(c.coordinate, state.board).map(p => idx.get(toCellId(p))).filter(j => playable[j]));
  const hubs = base.flatMap((a, i) => a ? [i] : []);
  const q = new Int32Array(n);
  const fresh = () => new Int32Array(n);
  function connect(t) {
    let count = 0;
    const { a, p } = t;
    p.fill(0);
    for (const i of hubs)
      if (a[i]) {
        p[i] = 1;
        q[count++] = i;
      }
    for (let h = 0; h < count; h++) {
      const i = q[h];
      for (const j of adj[i]) {
        if (p[j] || !land[j] || a[j] * a[i] <= 0)
          continue;
        p[j] = 1;
        q[count++] = j;
      }
    }
    return t;
  }
  function load(s) {
    const t = { a: fresh(), p: fresh(), spent: fresh(), counter: fresh() };
    for (const u of Object.values(s.units)) {
      const i = idx.get(u.cellId);
      t.a[i] = (s.players[u.ownerId].teamId === allies ? 1 : -1) * u.strength;
      t.spent[i] = Number(s.turn.exhaustedUnitIds.includes(u.id));
      t.counter[i] = s.turn.counterattacksUsed[u.cellId] || 0;
    }
    for (const [key, v] of Object.entries(s.turn.counterattacksUsed))
      t.counter[idx.get(key)] = v;
    return connect(t);
  }
  const root = load(state);
  const budget = options.maxNodes ?? 2400, deadline = performance.now() + (options.maxTimeMs ?? Infinity);
  let nodes = 0;
  function valid(limit) { return nodes < limit && performance.now() < deadline; }
  const charge = (t, i, add = 1) => { nodes += Math.abs(add); const a = t.a.slice(); a[i] += add; return { ...t, a }; };
  const renew = t => ({ ...t, spent: fresh(), counter: fresh() });
  function apply(t, i, j) {
    nodes++;
    const a = t.a.slice(), before = t.a[i], side = Math.sign(before), strength = Math.abs(before);
    const hold = Math.abs(a[j]), hit = strength - t.p[i];
    const out = { a, p: fresh(), spent: t.spent.slice(), counter: t.counter.slice() };
    if (hold) {
      const live = !t.spent[j] && t.counter[j] < (base[j] ? 6 : 1);
      if (live)
        out.counter[j]++;
      if (hit >= hold) {
        a[i] = side * t.p[i];
        a[j] = side * (hit - (live ? hold : 0));
      }
      else {
        a[j] += side * hit;
        if (live)
          a[i] = 0;
        else
          out.spent[i] = 1;
      }
    }
    else {
      a[i] = side * t.p[i];
      a[j] = side * Math.max(1, strength - 1);
    }
    connect(out);
    if (hold) {
      for (let k = 0; k < n; k++)
        if (t.p[k] && !out.p[k] && a[k] * t.a[k] > 0)
          a[k] -= Math.sign(a[k]);
    }
    if (a[j] * side > 0) {
      out.spent[j] = Number(strength <= 1 || (sea[i] && !sea[j]) || (hold > 0 && !out.p[j]) ||
        adj[j].some(k => base[k] && a[k] * side < 0));
    }
    if (!a[i])
      out.spent[i] = 0;
    return out;
  }
  const code = m => m.unitId ? idx.get(state.units[m.unitId].cellId) * n + (m.type === "reinforce-unit" ? idx.get(state.units[m.unitId].cellId) : idx.get(m.destinationId ?? m.targetId)) : -1;
  function actions(t, side) {
    const { a, p, spent } = t;
    const result = [];
    for (let i = 0; i < n; i++) {
      const str = a[i] * side;
      if (str <= p[i] || spent[i])
        continue;
      for (const j of adj[i]) {
        const foe = -side * a[j];
        if (foe < 0)
          continue;
        const force = str - p[i];
        let priority = 0;
        if (foe)
          priority = (base[j] ? 13 : 0) + (force >= foe ? 10 + p[j] : t.counter[j] ? 6 : 2);
        else {
          priority = base[j] ? 18 : land[j] ? p[i] ? 5 : 3 : 0;
          for (const k of adj[j]) {
            if (a[k] * side < 0)
              priority += base[k] ? 2 : 1;
            else if (!p[i] && p[k] && a[k] * side > 0 && land[j])
              priority += 2;
          }
        }
        result.push({ i, j, code: i * n + j, priority });
      }
    }
    return result.sort((a, b) => b.priority - a.priority);
  }
  // Find ingress and expansion paths once per board. Thresholds account
  // for leaving troops behind, sea exits, unpowered final moves and zones.
  const targets = fresh(), extend = fresh(), debt = fresh(), front = fresh();
  const exposure = fresh(), pressure = fresh(), risk = fresh();
  function routes(t) {
    const { a, p } = t;
    const rows = [];
    for (let start = 0; start < n; start++) {
      if (!a[start] || !p[start])
        continue;
      const side = Math.sign(a[start]);
      let size = 1;
      q[0] = start;
      debt.fill(-1);
      debt[start] = 0;
      front[start] = 1;
      const hits = [], growth = [], ports = [];
      for (let h = 0; h < size; h++) {
        const i = q[h], d = debt[i];
        for (const j of adj[i]) {
          if (a[j] * side > 0 || debt[j] !== -1)
            continue;
          debt[j] = d + 1;
          const connected = land[j] && (front[i] || base[j] || adj[j].some(k => a[k] * side > 0 && p[k]));
          front[j] = +connected;
          if (a[j]) {
            hits.push({ j, cost: d + front[i], distance: d + 1 });
          }
          else {
            if (connected)
              growth.push({ j, cost: d + 1 });
            if (adj[j].some(k => base[k] && a[k] * side < 0)) {
              ports.push({ j, cost: d + 1 });
              continue;
            }
            if ((sea[i] && !sea[j]) || d >= 4)
              continue;
            q[size++] = j;
          }
        }
      }
      rows.push({ i: start, side, hits, growth, ports });
    }
    return rows;
  }
  // Shortest paths from the currently actionable enemy units. Each enemy
  // contributes its force only once to a given target, even via many paths.
  function threats(t, side) {
    const { a, p } = t;
    exposure.fill(0);
    pressure.fill(0);
    risk.fill(0);
    for (let start = 0; start < n; start++) {
      const str = -side * a[start];
      if (str <= p[start])
        continue;
      let size = 1;
      q[0] = start;
      debt.fill(-1);
      debt[start] = 0;
      front[start] = p[start];
      for (let h = 0; h < size; h++) {
        const i = q[h], d = debt[i], force = Math.max(1, str - d) - front[i];
        if (force <= 0)
          continue;
        for (const j of adj[i]) {
          if (a[j] * side < 0 || debt[j] >= 0)
            continue;
          debt[j] = d + 1;
          exposure[j] = Math.max(exposure[j], force);
          if (d === 0)
            pressure[j] += force;
          risk[j] = Math.max(risk[j], force / (1 + d * 0.25));
          if (a[j] || d >= 4 || str <= d + 1 || (sea[i] && !sea[j]))
            continue;
          if (adj[j].some(k => base[k] && a[k] * side > 0))
            continue;
          front[j] = Number(land[j] && (front[i] || base[j] || adj[j].some(k => a[k] * side < 0 && p[k])));
          q[size++] = j;
        }
      }
    }
  }
  // Estimated board advantage. Income actually secured by both players is
  // the principal term. A mobile stack gets one best attack and a fraction
  // of a second, never the sum of all its mutually exclusive attacks.
  function evaluate(t, actor = 1) {
    let score = 0, own = 0, theirs = 0;
    const { a, p, spent } = t;
    for (const i of hubs)
      if (a[i] > 0)
        own++;
      else if (a[i] < 0)
        theirs++;
    if (!own)
      return -1e6;
    if (!theirs)
      return 1e6;
    score += (own - theirs) * 19;
    for (let i = 0; i < n; i++) {
      const val = a[i];
      if (!val)
        continue;
      const s = Math.sign(val), str = Math.abs(val), force = str - p[i];
      score += val * 1.45 + s * p[i] * 4.4;
      if (force <= 0 || s === actor && spent[i])
        continue;
      let best = 0, next = 0, exits = 0, canLand = 0;
      for (const j of adj[i]) {
        if (a[j] * s > 0)
          continue;
        if (!a[j]) {
          if (base[j])
            best = Math.max(best, 21);
          if (land[j]) {
            if (p[i])
              exits++;
            else if (adj[j].some(k => a[k] * s > 0 && p[k]))
              canLand++;
          }
          continue;
        }
        const hold = -s * a[j];
        const hit = force >= hold;
        const cost = base[j] ? (hit ? (force > hold ? 24 : 17) : 6 * force / hold)
          : hit ? ((p[j] ? 4.4 : 0.6) + (force > hold && land[j] && p[i] ? 3.8 : 0)) : 0.1;
        if (cost > best) {
          next = best;
          best = cost;
        }
        else if (cost > next)
          next = cost;
      }
      const growth = exits ? Math.min(force, 3) * 0.7 + Math.min(exits, 3) * 0.26 : canLand ? 2.9 : 0;
      const timing = s === actor ? 0.80 : 0.48;
      score += s * (timing * (best + 0.18 * next) + growth);
    }
    return score;
  }
  return { root, load, valid, charge, renew, apply, code, actions, evaluate, routes, threats, exposure, pressure, risk, n, adj, land, base, sea, idx, budget, get nodes() { return nodes; } };
}
