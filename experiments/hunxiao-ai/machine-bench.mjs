// Run from repository root with Node 24 and the experiment tsconfig.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createMatchFromMapCode, coreTerrainCatalog as T, coreUnitCatalog as U,
  coreMatchConditionCatalog as C, coreTerrainMod } from "../../packages/core-content/src/index.ts";
import { getLegalIntents, applyIntent, applyCommand, createRoamerSimulation, createRoamerBoard } from "../../packages/game-core/src/index.ts";
import { choosePointTurn } from "../../apps/web/src/rooms/ai-challenge/tree/point-search.js";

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
const samples = [];
let signature;
for (let run = 0; run < 4; run++) {
  const hash = createHash("sha256"), totals = {}, depth = [];
  let ms = 0;
  for (const { v, legal } of frames) {
    let result;
    const start = performance.now();
    choosePointTurn(v, { legal, maxNodes: 120000, inspect: r => { result = r; } });
    ms += performance.now() - start;
    const { machine: m, pv, score, nodes, positions, cutoffs } = result;
    assert.equal(nodes, m.actionsApplied + m.commutations + m.purchasePoints + m.tacticalEdges);
    depth.push(result.depth);
    hash.update(JSON.stringify([result.depth, score, pv.map(p => [p.moves, p.buys, p.winner])]));
    totals.peakPoolBytes = Math.max(totals.peakPoolBytes ?? 0, m.poolBytes);
    for (const [k, v] of Object.entries({ nodes, positions, cutoffs, ...m })) {
      if (k !== "poolBytes" && k !== "poolSlots") totals[k] = (totals[k] ?? 0) + v;
    }
  }
  const id = hash.digest("hex");
  signature ??= id;
  assert.equal(id, signature);
  if (run) samples.push(ms);
  if (run === 3) {
    const median = samples.slice().sort((a,b) => a-b)[1];
    console.log(JSON.stringify({ node: process.version, signature, depth, samplesMs: samples.map(Math.round),
      logicalPerSec: Math.round(totals.nodes * 1000 / median), ...totals }, null, 2));
  }
}

if (process.argv.includes("--rust")) {
  const bytes = readFileSync("apps/web/src/rooms/ai-challenge/rust/point.wasm");
  const times = [];
  for (let run = 0; run < 4; run++) {
    const hash = createHash("sha256");
    let nodes = 0, ms = 0;
    for (const { v, legal } of frames) {
      // Independent decisions, matching the JS benchmark without cross-turn memory.
      const search = createPointEngine(bytes);
      const start = performance.now();
      const sim = createRoamerSimulation(v, { patterns: coreTerrainMod.spatialPatterns, rules: coreTerrainMod.rules });
      const result = search(v, sim, { legal, rescue: false, progressive: false, fast: false, maxNodes: 120000, maxTimeMs: 30000 });
      ms += performance.now() - start;
      assert(result);
      nodes += result.nodes;
      hash.update(JSON.stringify([result.depth, result.score, result.pv.map(p => [p.moves, p.buys, p.winner])]));
    }
    assert.equal(hash.digest("hex"), signature, "Wasm depth, balance or principal variation differs");
    if (run) times.push(ms);
    if (run === 3) console.log({ engine: "Rust/Wasm", nodes, samplesMs: times.map(Math.round),
      speedup: samples.sort((a,b) => a-b)[1] / times.sort((a,b) => a-b)[1] });
  }
}

if (process.argv.includes("--wasm")) {
  const { compare } = await import("./machine-wasm.mjs");
  await compare(positions.map(s => createRoamerBoard(s, {
    patterns: coreTerrainMod.spatialPatterns, rules: coreTerrainMod.rules
  }).root));
}
