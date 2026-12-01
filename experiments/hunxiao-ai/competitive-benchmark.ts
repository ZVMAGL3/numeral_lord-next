import { parseArgs } from "node:util";
import {
  coreMatchConditionCatalog, coreTerrainCatalog, coreUnitCatalog, createMatchFromMapDefinition, type MapDefinition
} from "@numeral-lord/core-content";
import {
  applyIntent, calculateReinforcementIncome, getLegalIntents, getPoweredUnitIds,
  toAxialCoordinate, type GameIntent, type GameState, type PlayerState
} from "@numeral-lord/game-core";
import { chooseAiIntent } from "../../packages/game-core/src/ai/search.js";
import { createEnvironment, DEFAULT_MATCH_CONDITION_IDS } from "./environment.js";
import { createHeuristicEvaluator, search } from "./search.js";

type Policy = (state: GameState) => GameIntent | undefined | Promise<GameIntent | undefined>;
type Outcome = "win" | "loss" | "draw" | "cutoff";

const terrains = coreTerrainCatalog;
const units = coreUnitCatalog;
const matchConditions = coreMatchConditionCatalog;
const fixture = {
  version: 1,
  terrainLegend: { ".": "core/plain", S: "core/stronghold", "#": "core/mountain", "~": "core/ocean" },
  requiredTerrainModIds: [],
  players: 2,
  teams: [1, 2],
  matchConditionIds: DEFAULT_MATCH_CONDITION_IDS
} as const;

const maps: Readonly<Record<string, MapDefinition>> = {
  crossroads: {
    ...fixture, id: "crossroads", name: "十字路口", columns: 5,
    terrain: [".....", ".S.S.", "..S..", ".....", "....."].join(""),
    soldiers: [[6, 1, 3], [5, 1, 1], [8, 2, 3], [9, 2, 1]]
  },
  strait: {
    ...fixture, id: "strait", name: "海峡", columns: 7,
    terrain: [".......", ".S.~...", "..#S#..", "...~.S.", "......."].join(""),
    soldiers: [[8, 1, 3], [7, 1, 1], [26, 2, 3], [27, 2, 1]],
    specialUnits: [[17, "wild", 2]]
  }
};

function step(state: GameState, intent: GameIntent): GameState {
  const result = applyIntent(state, intent, `competitive-benchmark-${state.sequence}`, terrains, units, matchConditions);
  if (!result.accepted) {
    throw new Error(`Command ${JSON.stringify(intent)} rejected at sequence ${state.sequence}: ${result.error.code}`);
  }
  return result.state;
}

/** Independent one-action opponent that develops income, takes anchors, and looks for material gains. */
function greedyScore(state: GameState, actor: PlayerState): number {
  if (state.turn.phase === "finished") {
    const winners = state.result!.winningTeamIds;
    if (winners.length === 0 || winners.length > 1) return 0;
    return winners.includes(actor.teamId) ? 1_000_000 : -1_000_000;
  }

  const enemy = Object.values(state.players).find((player) => player.teamId !== actor.teamId)!;
  const powered = getPoweredUnitIds(state, terrains);
  const strongholds = Object.values(state.cells).filter((cell) => cell.terrainId === "core/stronghold");
  const scoreFor = (player: PlayerState) => {
    const objectives = strongholds.filter((cell) => !cell.unitId || state.units[cell.unitId]?.ownerId !== player.id);
    const targets = objectives.map((cell) => toAxialCoordinate(cell.coordinate));
    const owned = Object.values(state.units).filter((unit) => unit.ownerId === player.id);
    let score = calculateReinforcementIncome(state, player.id, terrains) * 2.6;
    let pressure = 0;
    for (const unit of owned) {
      const cell = state.cells[unit.cellId]!;
      const anchor = cell.terrainId === "core/stronghold";
      score += unit.strength + 0.25 + (anchor ? 13 : 0);
      if (powered.has(unit.id)) score += 0.45;
      const { q, r } = toAxialCoordinate(cell.coordinate);
      let distance = Infinity;
      for (const target of targets) {
        const deltaQ = q - target.q;
        const deltaR = r - target.r;
        distance = Math.min(distance, Math.max(Math.abs(deltaQ), Math.abs(deltaR), Math.abs(deltaQ + deltaR)));
      }
      pressure = Math.max(pressure, unit.strength ** 0.5 * 5 / (1 + distance));
      if (anchor) score += Math.min(unit.strength, 4) * 0.16;
    }
    return score + pressure;
  };
  return scoreFor(actor) - scoreFor(enemy);
}

function rankGreedy(state: GameState, legal = getLegalIntents(state, terrains, units)) {
  const actor = state.players[state.turn.currentPlayerId]!;
  return legal.map((intent) => ({
    intent,
    score: greedyScore(step(state, intent), actor)
  })).sort((left, right) => right.score - left.score);
}

// Both seats play each exact starting state. Pair zero is the authored opening.
// Extra pairs use a seeded short script of plausible moves for opening diversity.
function opening(initial: GameState, pair: number): GameState {
  let state = initial;
  let seed = pair;
  for (let index = 0; pair > 0 && index < 4 && state.turn.phase !== "finished"; index += 1) {
    const legal = getLegalIntents(state, terrains, units);
    const ranked = rankGreedy(state, legal.filter((intent) => intent.type === "move-unit" || intent.type === "reinforce-unit"));
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const choice = ranked.length ? ranked[(seed >>> 16) % Math.min(3, ranked.length)]!.intent : legal.at(-1)!;
    const next = step(state, choice);
    if (next.turn.phase === "finished") break;
    state = next;
  }
  return state;
}

async function play(initial: GameState, seat: number, candidate: Policy, opponent: Policy, maxActions: number) {
  let state = initial;
  const times: number[] = [];
  for (let action = 0; action < maxActions && state.turn.phase !== "finished"; action += 1) {
    const isCandidate = state.players[state.turn.currentPlayerId]!.seat === seat;
    const start = performance.now();
    const intent = await (isCandidate ? candidate : opponent)(state);
    if (isCandidate) times.push(performance.now() - start);
    if (!intent) throw new Error(`Policy returned no command at sequence ${state.sequence}`);
    state = step(state, intent);
  }
  const winners = state.result?.winningTeamIds ?? [];
  const candidateTeam = Object.values(state.players).find((player) => player.seat === seat)!.teamId;
  const outcome: Outcome = state.turn.phase !== "finished" ? "cutoff"
    : winners.length !== 1 ? "draw" : winners.includes(candidateTeam) ? "win" : "loss";
  return { outcome, actions: state.sequence - initial.sequence, round: state.turn.round, times };
}

function latency(times: number[]) {
  const ordered = times.toSorted((a, b) => a - b);
  const percentile = (fraction: number) => {
    const value = ordered[Math.ceil(ordered.length * fraction) - 1];
    return value === undefined ? null : Number(value.toFixed(1));
  };
  return { decisions: times.length, p50Ms: percentile(0.50), p95Ms: percentile(0.95), maxMs: percentile(1) };
}

const { values } = parseArgs({ options: {
  map: { type: "string", default: "all" },
  pairs: { type: "string", default: "2" },
  nodes: { type: "string", default: "350" },
  "time-ms": { type: "string" },
  simulations: { type: "string", default: "16" },
  "max-actions": { type: "string", default: "600" }
} });

function positiveInteger(text: string, option: string): number {
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${option} must be a positive integer.`);
  return value;
}

const pairs = positiveInteger(values.pairs, "--pairs");
const nodes = positiveInteger(values.nodes, "--nodes");
const timeMs = values["time-ms"] === undefined ? undefined : positiveInteger(values["time-ms"], "--time-ms");
const simulations = positiveInteger(values.simulations, "--simulations");
const maxActions = positiveInteger(values["max-actions"], "--max-actions");
const mapNames = ["hunxiao", ...Object.keys(maps)];
const selectedMaps = values.map === "all" ? mapNames : [values.map];
if (selectedMaps.some((name) => !mapNames.includes(name))) throw new Error(`--map must be all or one of ${mapNames.join(", ")}.`);

const env = createEnvironment();
const legacyEvaluator = createHeuristicEvaluator(env);
const candidate: Policy = (state) => chooseAiIntent(state, terrains, units, matchConditions,
  { maxNodes: nodes, maxTimeMs: timeMs ?? Infinity });
const legacy: Policy = async (state) => (await search(env, state, legacyEvaluator, { simulations, temperature: 0 })).intent;
const greedy: Policy = (state) => rankGreedy(state)[0]?.intent;
const totals: Record<Outcome, number> = { win: 0, loss: 0, draw: 0, cutoff: 0 };
const allTimes: number[] = [];

for (const map of selectedMaps) {
  const hunxiao = map === "hunxiao";
  const initial = hunxiao ? env.initialState() : createMatchFromMapDefinition(maps[map]!);
  for (let pair = 0; pair < pairs; pair += 1) {
    const start = opening(initial, pair);
    for (const seat of [1, 2]) {
      const { times, ...game } = await play(start, seat, candidate, hunxiao ? legacy : greedy, maxActions);
      totals[game.outcome] += 1;
      allTimes.push(...times);
      console.log(JSON.stringify({ map, opponent: hunxiao ? "legacy-heuristic-puct" : "tactical-greedy",
        pair, openingSequence: start.sequence, seat, ...game, ...latency(times) }));
    }
  }
}

console.log(JSON.stringify({ pairsPerMap: pairs, candidateNodes: nodes, candidateTimeMs: timeMs, legacySimulations: simulations,
  maxActions, totals, ...latency(allTimes) }));
