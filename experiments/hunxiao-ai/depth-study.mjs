// Run from repository root with Node 24 and the experiment tsconfig.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { createMatchFromMapCode, coreTerrainCatalog as T, coreUnitCatalog as U,
  coreMatchConditionCatalog as C, coreTerrainMod } from "../../packages/core-content/src/index.ts";
import { getLegalIntents, applyIntent, applyCommand, createRoamerSimulation } from "../../packages/game-core/src/index.ts";


import { createPointEngine } from "../../apps/web/src/rooms/ai-challenge/rust/engine.ts";

const recording = process.argv[2] && process.argv[2] !== "-" ?
  JSON.parse(readFileSync(process.argv[2], "utf8").replace(/^\uFEFF/, "")) : null;
const map = recording?.mapCode ?? readFileSync("apps/web/src/rooms/ai-challenge-map.json", "utf8");
const positions = [];
let state = createMatchFromMapCode(map), seed = 18457;
if (!recording) positions.push(state);
for (let i = 0; !state.result && i < (recording?.commands.length ?? 300) && positions.length < 8; i++) {
  const actor = state.turn.currentPlayerId;
  const legal = getLegalIntents(state, T, U);
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  const step = recording ? applyCommand(state, recording.commands[i], T, U, C) :
    applyIntent(state, legal[Math.floor(seed / 2**32 * legal.length)], "bench-" + i, T, U, C);
  assert(step.accepted);
  state = step.state;
  if (!state.result && state.turn.currentPlayerId !== actor &&
      (!recording || state.turn.currentPlayerId !== recording.playerId)) positions.push(state);
}
assert(positions.length);
const frames = positions.map(v => ({ v, legal: getLegalIntents(v, T, U) }));
// Prove loss within one reply only if every defense has an executable
// winning response. Time, state and transition caps can only yield unknown.
function proveLoss(sim) {
  const end = performance.now() + 1000;
  const defenses = new Set(), seen = new Set();
  let steps = 0, answered = 0;
  const key = x => [x.phase, x.funds[1], x.t.a.join(","), x.t.spent.join(""), x.t.counter.join(",")].join("/");
  const stop = Symbol();
  function step(x, m) {
    if (++steps > 100000 || performance.now() >= end) throw stop;
    return sim.step(x, m);
  }
  function win(x, visited, depth) {
    if (x.winner) return x.winner === -1;
    if (depth > 128) throw stop;
    if (x.phase !== "action" || x.side !== -1) return false;
    const id = key(x);
    if (visited.has(id)) return false;
    visited.add(id);
    const moves = [...sim.legal(x).values()].filter(m => m.j !== undefined);
    moves.sort((a,b) => Number(sim.base[b.j] && x.t.a[b.j] > 0) - Number(sim.base[a.j] && x.t.a[a.j] > 0));
    return moves.some(m => win(step(x,m), visited, depth+1));
  }
  function all(x, start, depth) {
    if (depth > 256) throw stop;
    if (x.winner) return x.winner === -1;
    if (x.side === -1) {
      const id = key(x);
      if (defenses.has(id)) return true;
      defenses.add(id);
      if (win(x,new Set(),0)) { answered++; return true; }
      return false;
    }
    if (x.phase === "action") {
      const id = key(x);
      if (seen.has(id)) return true;
      seen.add(id);
    }
    for (const m of sim.legal(x).values()) {
      // Buying in ascending cell order enumerates every allocation once.
      // Ending the phase early is legal and carries the balance forward.
      const buy = m.type === "reinforce-unit";
      if (buy && m.i < start) continue;
      if (!all(step(x,m), buy ? m.i : 0, depth+1)) return false;
    }
    return true;
  }
  let proven = false;
  try { proven = all(sim.root, 0, 0); } catch (e) { if (e !== stop) throw e; }
  return { proven, defenses: defenses.size, answered, steps };
}
function combinations(f, k) {
  let n = 1n;
  for (let i = 1; i < k; i++) n = n * BigInt(f+i) / BigInt(i);
  return n.toString();
}

const bytes = readFileSync("apps/web/src/rooms/ai-challenge/rust/point.wasm");
for (const {v, legal} of frames) {
  const sim = createRoamerSimulation(v, { patterns: coreTerrainMod.spatialPatterns, rules: coreTerrainMod.rules });
  const { t, funds } = sim.root;
  const k = t.a.filter((v,i) => v > 0 && t.p[i]).length;
  const runs = [];
  for (const width of [2,3,4]) {
    const engine = createPointEngine(bytes);
    const started = performance.now();
    const r = engine(v, sim, { legal, width, maxDepth: 24, maxNodes: 1200000, maxTimeMs: 1800 });
    assert(r?.pv.length);
    if (process.argv.includes("--compare") && width === 3) {
      const opts = { legal, width, maxDepth: 6, maxNodes: 3000000, maxTimeMs: 30000 };
      const reference = createPointEngine(bytes)(v, sim, { ...opts, fast: false });
      const accelerated = createPointEngine(bytes)(v, sim, opts);
      assert(reference?.depth && accelerated?.depth);
      assert.deepEqual(accelerated.iterations.map(x => [x.depth,x.score]),
        reference.iterations.map(x => [x.depth,x.score]), "PVS disagrees with full-window search");
    }
    runs.push({ width, ms: Math.round(performance.now()-started), depth: r.depth, nodes: r.nodes,
      plans: r.plans, firsts: r.firsts, added: r.added, boundHits: r.boundHits, memoryBytes: r.memoryBytes, rescued: r.rescued, plan: r.pv[0], iterations: r.iterations });
  }
  const check = runs.some(r => r.rescued || r.iterations[0]?.score === -1) ? proveLoss(sim) : undefined;
  console.log(JSON.stringify({ sequence: v.sequence, legal: legal.length, allocations: combinations(funds[1],k), runs, check }));
}