// Compare the same official positions at equal logical search limits.
// A baseline checkout is optional. This measures search, not win rate.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { coreTerrainCatalog as terrains, coreUnitCatalog as units, coreMatchConditionCatalog as conditions,
  createMatchFromMapCode } from "../../packages/core-content/src/index.ts";
import { applyIntent } from "../../packages/game-core/src/index.ts";
import { createTurnQueue } from "../../apps/web/src/rooms/ai-challenge/turn-queue.ts";
import { chooseAiIntent } from "../../apps/web/src/rooms/ai-challenge/tree/choose.js";

const file = "apps/web/src/rooms/ai-challenge/tree/choose.js";
const baseline = process.argv[2] && (await import(pathToFileURL(resolve(process.argv[2], file)).href)).chooseAiIntent;
let state = createMatchFromMapCode(readFileSync("apps/web/src/rooms/ai-challenge-map.json", "utf8"));
const queue = createTurnQueue(), totals = {};
const memory = new Map(), oldMemory = new Map(), times = [[], []];
const maxNodes = 12000;
let decisions = 0, different = 0;
function search(fn, index) {
  let captured;
  const start = performance.now();
  const move = fn(state, terrains, units, conditions, {
    maxNodes, memory: index ? oldMemory : memory,
    metrics: counts => {
      for (const [key, value] of Object.entries(counts)) totals[key] = (totals[key] ?? 0) + value;
    },
    onPlan: (plan, alternatives) => { captured = [plan, alternatives]; }
  });
  times[index].push(performance.now() - start);
  if (captured && index) captured[0].finish?.();
  return { move, captured };
}
while (!state.result && decisions < 24 && state.sequence < 600) {
  let intent = queue.take(state, terrains);
  if (!intent) {
    let previous;
    if (baseline && decisions % 2) previous = search(baseline, 1);
    const { move, captured } = search(chooseAiIntent, 0);
    if (baseline && !(decisions % 2)) previous = search(baseline, 1);
    decisions++;
    if (previous && JSON.stringify(previous.move) !== JSON.stringify(move)) different++;
    if (captured) queue.prepare(state, terrains, ...captured);
    intent = queue.take(state, terrains) ?? move;
  }
  const result = applyIntent(state, intent, "profile-" + state.sequence, terrains, units, conditions);
  if (!result.accepted) throw new Error(result.error.code);
  state = result.state;
}
const ms = times.map(rows => Math.round(rows.reduce((n, t) => n + t, 0)));
console.log({ decisions, commands: state.sequence, different, currentMs: ms[0], baselineMs: ms[1], totals });
