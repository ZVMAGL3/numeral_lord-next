// Run via tsx --tsconfig experiments/hunxiao-ai/tsconfig.json
// experiments/hunxiao-ai/verify-families.mts [2|3|4] [trials] [seed] [--wide]
import { readFileSync } from "node:fs";
import { coreTerrainMod, createMatchFromMapDefinition } from "../../packages/core-content/src/index.ts";
import { createRoamerSimulation } from "../../packages/game-core/src/index.ts";
import { createGraph } from "../../apps/web/src/rooms/ai-challenge/rust/graph.ts";

const args = process.argv.filter(arg => arg !== "--wide");
const depth = Number(args[2] ?? 4);
if (![2, 3, 4].includes(depth)) throw Error("Expected 2, 3 or 4 handoffs");
const trials = Number(args[3] ?? 600);
let seed = Number(args[4] ?? 8232);
const pick = (n: number) => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) >>> 8) % n;
const map = JSON.parse(readFileSync("apps/web/src/rooms/ai-challenge-map.json", "utf8"));
const bytes = new Uint8Array(readFileSync("apps/web/src/rooms/ai-challenge/rust/point.wasm"));
const fast = createGraph(bytes);
const full = createGraph(bytes, true);
const cells = depth === 2 ? [0,1,2,6,7,8,72,80] : depth === 3 ? [0,1,2,9,10,11,18,19,20] : [0,1,2,9,10];
const anchors = depth === 2 ? [0,2,3,5,6,7] : depth === 3 ? [0,3,6,8] : [0,2,4];
const limit = depth === 4 ? 200000 : 16000;
const totals = { compared: 0, oversized: 0, states: 0, families: 0, deferred: 0, four: 0, narrowed: 0, matrices: 0, sharedSteps: 0, adaptive: 0, covered: 0, mixed: 0, strikes: 0 };
for (let trial = 0; trial < trials; trial++) {
  const terrain = Array(81).fill("B");
  // Disconnected empty cells cannot affect play, but force the
  // large-map dispatcher for an independent comparison.
  if (depth > 2 && process.argv.includes("--wide")) terrain.fill("A",63);
  const soldiers = [];
  for (const [k, i] of cells.entries()) {
    const hub = anchors.includes(k);
    terrain[i] = hub ? "D" : pick(3) ? "A" : "E";
    if (!hub && !pick(2)) continue;
    if (depth === 2) {
      soldiers.push([i, [1,1,2,1,2,2,1,2][k], k >= 6 ? 1 : pick(3) + 1]);
    } else {
      soldiers.push([i, k === 0 ? 1 : k === (depth === 4 ? 2 : 8) ? 2 : pick(2) + 1, pick(2) + 1]);
    }
  }
  const state = createMatchFromMapDefinition({ ...map, terrain: terrain.join(""), soldiers });
  const sim = createRoamerSimulation(state, { patterns: coreTerrainMod.spatialPatterns ?? [], rules: coreTerrainMod.rules ?? [] });
  const side = pick(2) ? 1 : -1;
  const x = { ...sim.root, side, phase: "reinforcement" as const };
  x.funds[side] = depth === 4 ? 2 : 2 + pick(2);
  x.funds[-side] = 0;
  const b = full.position(sim, [], side, true, x).id;
  const seen = new Set<number>();
  function expand(id: number, left: number): boolean {
    const key = id * (depth + 1) + left;
    if (!left || seen.has(key)) return true;
    seen.add(key);
    if (seen.size > limit) return false;
    for (const edge of full.commands(id, true)) {
      if ((edge & 3) !== 2 && !expand(edge >>> 2, left - (edge & 1))) return false;
    }
    return true;
  }
  // The size guard applies only to test fixture selection.
  if (!expand(b, depth)) {
    totals.oversized++;
    continue;
  }
  const a = fast.position(sim, [], side, true, x).id;
  const expected = full.estimate(b, depth, 5000);
  const actual = fast.estimate(a, depth, 5000);
  if (!Number.isFinite(expected) || actual !== expected) {
    throw Error(JSON.stringify({ trial, depth, expected, actual, terrain: terrain.join(""), soldiers, side, funds: x.funds }));
  }
  const m = fast.metrics();
  for (const key of ["families", "deferred", "four", "narrowed", "matrices", "sharedSteps", "adaptive", "covered", "mixed", "strikes"] as const) totals[key] += m[key]!;
  totals.compared++;
  totals.states += seen.size;
}
console.log(JSON.stringify({ depth, trials, ...totals }));
if (!totals.compared) throw Error("No fixture was compared");
