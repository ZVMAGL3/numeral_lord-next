// Hunxiao planner for the standard two-seat, one-step roamer rules.
// Signed stacks are relative to the root actor. Only the shared game engine
// advances the actual match. A hypothetical turn has fresh per-cell counters.
import { createRoamerBoard, createRoamerSimulation, createAssaultAnalyzer, powerCuts } from "@numeral-lord/game-core";
import { coreTerrainMod } from "@numeral-lord/core-content";
import { actionFeatures } from "./action-value.js";
import model from "./action-value.json";
import { aiIntentKey } from "../search.js";
export { aiIntentKey };
export function planner(state, options = {}) {
  const rules = { patterns: coreTerrainMod.spatialPatterns, rules: coreTerrainMod.rules };
  const board = createRoamerBoard(state, rules);
  const engine = createRoamerSimulation(state, rules);
  const { root, renew, n, idx, base, sea, land, adj, hubs } = board;
  const q = new Int32Array(n);
  const fresh = () => new Int32Array(n);
  const budget = options.maxNodes ?? 2400, deadline = performance.now() + (options.maxTimeMs ?? Infinity);
  const stats = { mergedPurchases: 0, chargeHits: 0, edgeHits: 0, transpositions: 0, scoreHits: 0, deployments: 0, deploymentHits: 0,
    cuts: 0, cutHits: 0, inferred: 0, inferenceHits: 0, expansionHits: 0 };
  let nodes = 0;
  // Count logical edges, including commutations, so a fixed budget keeps
  // identical beam boundaries and ordering across implementations.
  stats.commutations = 0;
  function commuted() {
    nodes++;
    stats.commutations++;
  }
  function valid(limit) { return nodes < limit && performance.now() < deadline; }
  // Alternative allocations frequently share a purchase prefix.
  // Cache the immutable transition, not the preference or remaining balance.
  let purchases = new WeakMap();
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
  function apply(t, i, j, out) {
    nodes++;
    if (!out) return board.apply(t, i, j);
    replies.delete(out);
    return board.applyInto(t, i, j, out);
  }
  const code = m => m.unitId ? idx.get(state.units[m.unitId].cellId) * n + (m.type === "reinforce-unit" ? idx.get(state.units[m.unitId].cellId) : idx.get(m.destinationId ?? m.targetId)) : -1;
  const actions = board.actions;
  function alive(t) {
    let own = false, rival = false;
    for (const i of hubs) {
      if (t.a[i] > 0) own = true;
      if (t.a[i] < 0) rival = true;
      if (own && rival) return true;
    }
    return false;
  }
  // Forecast one payment and the observed probability of losing supply.
  function evaluate(t, side) {
    if (!hubs.some(i => t.a[i] > 0)) return -Infinity;
    if (!hubs.some(i => t.a[i] < 0)) return Infinity;
    if (options.pointsOnly) {
      let diff = 0;
      // Order prefixes by the material swing if both players stop.
      // This preserves expansion moves that only affect the next payment.
      for (let i = 0; i < n; i++) diff += t.a[i] + Math.sign(t.a[i]) * t.p[i];
      return diff;
    }
    return side * actionFeatures({ n, adj, base, cuts }, t, side, model.risk).score;
  }

  // Search for an executable assault, including a sacrificial first strike.
  // No sum of mutually exclusive attacks can serve as proof of a win.
  function finish(t, side, limit) {
    const anchors = hubs.filter(i => side * t.a[i] < 0);
    if (anchors.length !== 1 || !valid(limit)) return;
    const target = anchors[0];
    if (!adj[target].some(i => t.a[i] * side > t.p[i] && !t.spent[i])) return;
    const x = { ...engine.root, t, phase: "action", side };
    const analysis = createAssaultAnalyzer(engine, x)(target, { commands: 7, transitions: limit - nodes });
    nodes += analysis.edges;
    if (analysis.best?.value !== Number.MAX_SAFE_INTEGER) return;
    return encodePath(analysis.best.path);
  }
  function encodePath(path) {
    return path.map(key => {
      const [, from, to] = key.split("|");
      return idx.get(from) * n + idx.get(to);
    });
  }

  // Find ingress and expansion paths once per board. Thresholds account
  // for leaving troops behind, sea exits, unpowered final moves and zones.
  const debt = fresh(), front = fresh();
  const exposure = fresh(), pressure = fresh();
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
      const hits = [], growth = [];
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
              continue;
            }
            if ((sea[i] && !sea[j]) || d >= 4)
              continue;
            q[size++] = j;
          }
        }
      }
      rows.push({ i: start, side, hits, growth });
    }
    return rows;
  }
  // Shortest paths from the currently actionable enemy units. Each enemy
  // contributes its force only once to a given target, even via many paths.
  function threats(t, side) {
    const { a, p } = t;
    exposure.fill(0);
    pressure.fill(0);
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
  // Charging and renewing preserve the same power array and occupancy.
  // Other transitions create a fresh array. Threats additionally depend on
  // enemy strengths, so only share them within one friendly buying phase.
  let cutsByGrid = new WeakMap(), contexts = new WeakMap();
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
  // Test one fully reinforced target at a time. A weak guard would end
  // the search on the first capture, hiding attacks through vacated cells.
  // Only the force and path transfer to other allocations, never the score.
  const replies = new WeakMap();
  // State and power arrays are recycled between expansions. Caches keyed
  // by these identities must expire before the next graph writes a slot.
  function beginGraph() {
    purchases = new WeakMap();
    cutsByGrid = new WeakMap();
    contexts = new WeakMap();
    return pool;
  }
  const pool = [];
  function defense(t, side, funds, limit, ctx) {
    if (ctx.guard?.t === t && ctx.guard.funds === funds) return ctx.guard;
    const force = fresh(), paths = [];
    const guard = ctx.guard = { t, funds, force, paths };
    if (!valid(limit)) return guard;
    const active = j => -side * t.a[j] > t.p[j];
    const targets = ctx.routes.filter(({ i }) => {
      if ((!ctx.cuts[i] && !base[i]) || !ctx.pressure[i]) return false;
      const first = adj[i].find(active);
      return adj[i].some(j => (j !== first && active(j)) ||
        (t.a[j] * side <= 0 && adj[j].some(k => k !== first && active(k))));
    }).sort((a, b) => Number(base[b.i]) - Number(base[a.i]) || ctx.cuts[b.i] - ctx.cuts[a.i]);
    if (!targets.length) return guard;
    const freshTurn = renew(t);
    let left = targets.length;
    for (const { i } of targets) {
      if (!valid(limit)) break;
      const x = { ...engine.root, phase: "action", side: -side, t: board.charge(freshTurn, i, side * funds) };
      const transitions = Math.min(48, Math.ceil((limit - nodes) / left--));
      const result = createAssaultAnalyzer(engine, x)(i, { commands: 7, transitions });
      nodes += result.edges;
      // A bounded search proves a lower bound even when truncated.
      force[i] = result.peakForce;
      if (result.strongest && force[i] > Math.max(ctx.pressure[i], ctx.exposure[i]))
        paths.push({ target: i, moves: encodePath(result.strongest.path) });
    }
    return guard;
  }
  return { root, stats, commuted, beginGraph, alive, pointsOnly: options.pointsOnly, cuts, deployment, defense, replies, valid, charge, renew, apply, code, actions, evaluate, finish, n, adj, land, base, sea, idx, budget, get nodes() { return nodes; } };
}
