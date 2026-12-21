// From the repository root, use tsx --tsconfig experiments/hunxiao-ai/tsconfig.json
// experiments/hunxiao-ai/depth.mts [--midgame] [--reuse] [--extended]. Metrics are cumulative with --reuse.
import { readFileSync } from "node:fs";
import { coreTerrainCatalog, coreTerrainMod, coreUnitCatalog, coreMatchConditionCatalog,
  createMatchFromMapDefinition } from "../../packages/core-content/src/index.ts";
import { applyIntent, createRoamerSimulation, getLegalIntents, type GameState } from "../../packages/game-core/src/index.ts";
import { createGraph, solveRoots } from "../../apps/web/src/rooms/ai-challenge/rust/graph.ts";

const map = JSON.parse(readFileSync("apps/web/src/rooms/ai-challenge-map.json", "utf8"));
const start = createMatchFromMapDefinition(map);
// Reconstructed second-round position from the training screenshots.
map.soldiers = [[1,1,1], [10,1,1], [11,1,2], [18,1,1], [49,1,1], [50,1,2], [57,1,3], [30,2,1], [51,2,1], [69,2,3], [70,2,1], [79,2,3]];
const state = createMatchFromMapDefinition(map);
state.turn.currentPlayerId = "player-2";
state.turn.round = 2;
state.players["player-1"]!.reinforcementPoints = 0;
state.players["player-2"]!.reinforcementPoints = 4;

const bytes = new Uint8Array(readFileSync("apps/web/src/rooms/ai-challenge/rust/point.wasm"));
const legal = (x: GameState) => getLegalIntents(x, coreTerrainCatalog, coreUnitCatalog);
function play(x: GameState, from: string, to: string) {
  const m = legal(x).find(m => "unitId" in m && m.unitId === from && "destinationId" in m && m.destinationId === to);
  if (!m) throw Error("Missing fixture move");
  const played = applyIntent(x, m, "test", coreTerrainCatalog, coreUnitCatalog, coreMatchConditionCatalog);
  if (!played.accepted) throw Error("Illegal fixture move");
  return played.state;
}
const cases = [
  ["open", start, 10000],
  ["buy", play(start, "seat-1-cell-10", "0,2"), 1500],
  ["before", state, 10000],
  ["after", play(state, "seat-2-cell-69", "6,6"), 4000]
] as const;
const midgame = process.argv.includes("--midgame");
const warm = process.argv.includes("--reuse");
const shared = createGraph(bytes);
for (const [name, x, ms] of cases.slice(midgame ? 2 : 0)) {
  const graph = warm ? shared : createGraph(bytes);
  const sim = createRoamerSimulation(x, { patterns: coreTerrainMod.spatialPatterns ?? [], rules: coreTerrainMod.rules ?? [] });
  const keys = legal(x).map(m => sim.key(x, m));
  const t = performance.now();
  const side = x.turn.currentPlayerId === "player-1" ? 1 : -1;
  const completedMs: number[] = [];
  const calls = new Map<number, number>();
  const measured: typeof graph = { ...graph, estimate(id, depth, time, limit) {
    const result = graph.estimate(id, depth, time, limit);
    if (Number.isFinite(result)) calls.set(depth, (calls.get(depth) ?? 0) + 1);
    return result;
  } };
  const budget = process.argv.includes("--extended") ? 30000 : ms;
  const r = solveRoots(measured, sim, keys, t + budget, undefined, Infinity, side, () => {
    completedMs.push(Math.round(performance.now() - t));
  });
  if (!r) throw Error("Unsupported benchmark position");
  const elapsed = Math.round(performance.now() - t);
  const { states, bytes: memory, streamed, hits, cuts, boundHits, grouped, symbolic, reused, sectors, frozen, localHits, families, deferred, four, narrowed, matrices, sharedSteps, adaptive, covered, mixed, strikes, ordered } = graph.metrics();
  console.log(JSON.stringify({ name, warm, budget, elapsed, states, MiB: Math.round(memory / 1048576),
    streamed, hits, cuts, boundHits, grouped, symbolic, reused, sectors, frozen, localHits, families, deferred, four, narrowed, matrices, sharedSteps, adaptive, covered, mixed, strikes, ordered, depth: r.estimateDepth, completedMs,
    nextDepthFinished: sim.root.phase === "action" ? calls.get(r.estimateDepth + 1) ?? 0 : undefined, values: r.estimates }));
}
