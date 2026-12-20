// Hunxiao planner for the standard two-seat, one-step roamer rules.
// Signed stacks are relative to the root actor. Only the shared game engine
// advances the actual match. A hypothetical turn has fresh per-cell counters.
import { createRoamerBoard, powerCuts } from "@numeral-lord/game-core";
import { coreTerrainMod } from "@numeral-lord/core-content";
import { aiIntentKey } from "../search.js";
export { aiIntentKey };
export function planner(state, options = {}) {
  const board = createRoamerBoard(state, { patterns: coreTerrainMod.spatialPatterns, rules: coreTerrainMod.rules });
  const { root, renew, n, idx, base, sea, land, adj, hubs } = board;
  const q = new Int32Array(n);
  const fresh = () => new Int32Array(n);
  const budget = options.maxNodes ?? 2400, deadline = performance.now() + (options.maxTimeMs ?? Infinity);
  const stats = { chargeHits: 0, edgeHits: 0, transpositions: 0, scoreHits: 0, deployments: 0, deploymentHits: 0,
    cuts: 0, cutHits: 0, inferred: 0, inferenceHits: 0, expansionHits: 0 };
  let nodes = 0;
  function valid(limit) { return nodes < limit && performance.now() < deadline; }
  // Alternative reinforcement profiles frequently share a purchase prefix.
  // Cache the immutable transition, not the preference or remaining balance.
  const purchases = new WeakMap();
  function charge(t, i, add = 1) {
    let row = purchases.get(t);
    if (!row) purchases.set(t, row = new Map());
    const key = add * n + i;
    if (row.has(key)) {
      stats.chargeHits += Math.abs(add);
      return row.get(key);
    }
    nodes += Math.abs(add);
    const after = board.charge(t, i, add);
    row.set(key, after);
    return after;
  }
  function apply(t, i, j) {
    nodes++;
    return board.apply(t, i, j);
  }
  const code = m => m.unitId ? idx.get(state.units[m.unitId].cellId) * n + (m.type === "reinforce-unit" ? idx.get(state.units[m.unitId].cellId) : idx.get(m.destinationId ?? m.targetId)) : -1;
  function actions(t, side) {
    const { a, p } = t;
    const result = board.actions(t, side);
    for (const move of result) {
      const { i, j } = move;
      const foe = -side * a[j], force = side * a[i] - p[i];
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
      move.priority = priority;
    }
    return result.sort((a, b) => b.priority - a.priority);
  }
  // Find ingress and expansion paths once per board. Thresholds account
  // for leaving troops behind, sea exits, unpowered final moves and zones.
  const debt = fresh(), front = fresh();
  const exposure = fresh(), pressure = fresh(), risk = fresh();
  function routes(t, onlySide) {
    const { a, p } = t;
    const rows = [];
    for (let start = 0; start < n; start++) {
      if (!a[start] || !p[start])
        continue;
      const side = Math.sign(a[start]);
      if (onlySide && side !== onlySide) continue;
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
  // Charging and renewing preserve the same power array and occupancy.
  // Other transitions create a fresh array. Threats additionally depend on
  // enemy strengths, so only share them within one friendly buying phase.
  const cutsByGrid = new WeakMap(), contexts = new WeakMap();
  function cuts(t) {
    if (cutsByGrid.has(t.p)) {
      stats.cutHits++;
      return cutsByGrid.get(t.p);
    }
    stats.cuts++;
    const value = powerCuts({ adj, base }, { t });
    cutsByGrid.set(t.p, value);
    return value;
  }
  function deployment(t, side) {
    const prior = contexts.get(t.p);
    if (prior?.side === side && prior.enemy.every((v, i) => v === Math.min(0, t.a[i] * side))) {
      stats.deploymentHits++;
      return prior;
    }
    stats.deployments++;
    threats(t, side);
    const context = { side, enemy: t.a.map(v => Math.min(0, side * v)), routes: routes(t, side),
      cuts: cuts(t), pressure: pressure.slice(), exposure: exposure.slice() };
    contexts.set(t.p, context);
    return context;
  }
  return { root, stats, cuts, deployment, valid, charge, renew, apply, code, actions, evaluate, routes, threats, exposure, pressure, risk, n, adj, land, base, sea, idx, budget, get nodes() { return nodes; } };
}
