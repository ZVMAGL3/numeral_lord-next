import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import {
  coreMatchConditionCatalog, coreTerrainCatalog, coreUnitCatalog, createMatchFromMapDefinition, parseMapCode,
  type MapDefinition
} from "../../packages/core-content/src/index.js";
import {
  applyIntent, calculateReinforcementIncome, chooseAiIntent, getLegalIntents, hasTerrainCapability,
  type AiEvaluationWeights, type GameIntent, type GameState, type PlayerState
} from "../../packages/game-core/src/index.js";
import type { LeagueGame } from "./league-rating.js";

export const LEAGUE_MAPS = ["hunxiao", "crossroads", "strait", "plateau", "crossing"] as const;
export type LeagueMap = typeof LEAGUE_MAPS[number];

export interface LeaguePolicy {
  readonly id: string;
  readonly kind?: "search" | "greedy";
  readonly weights?: Partial<AiEvaluationWeights>;
}

export interface LeagueJob {
  readonly map: LeagueMap;
  readonly opening: number;
  readonly first: LeaguePolicy;
  readonly second: LeaguePolicy;
  readonly nodes: number;
  readonly maxActions: number;
}

export interface LeagueReplay extends LeagueGame {
  readonly openingMoves: readonly GameIntent[];
  readonly moves: readonly GameIntent[];
  readonly elapsedMs: number;
}

const terrains = coreTerrainCatalog;
const units = coreUnitCatalog;
const conditions = coreMatchConditionCatalog;
const mapDefaults = {
  version: 1,
  terrainLegend: { ".": "core/plain", S: "core/stronghold", "#": "core/mountain", "~": "core/ocean" },
  requiredTerrainModIds: [],
  players: 2,
  teams: [1, 2],
  matchConditionIds: ["core/lose-all-survival-anchors", "core/last-team-standing"]
} as const;

// The official challenge and the two public benchmark boards match the browser
// and benchmark starting positions. The other boards expose different fronts.
const maps: Readonly<Record<LeagueMap, MapDefinition>> = {
  hunxiao: parseMapCode(readFileSync(new URL("../../apps/web/src/rooms/ai-challenge-map.json", import.meta.url), "utf8")),
  crossroads: {
    ...mapDefaults, id: "crossroads", name: "十字路口", columns: 5,
    terrain: [".....", ".S.S.", "..S..", ".....", "....."].join(""),
    soldiers: [[6, 1, 3], [5, 1, 1], [8, 2, 3], [9, 2, 1]]
  },
  strait: {
    ...mapDefaults, id: "strait", name: "海峡", columns: 7,
    terrain: [".......", ".S.~...", "..#S#..", "...~.S.", "......."].join(""),
    soldiers: [[8, 1, 3], [7, 1, 1], [26, 2, 3], [27, 2, 1]],
    specialUnits: [[17, "wild", 2]]
  },
  plateau: {
    ...mapDefaults, id: "plateau", name: "高地", columns: 6,
    terrain: ["......", ".S..#.", ".#SS#.", ".#..S.", "......"].join(""),
    soldiers: [[7, 1, 4], [8, 1, 2], [22, 2, 4], [21, 2, 2]]
  },
  crossing: {
    ...mapDefaults, id: "crossing", name: "河口", columns: 8,
    terrain: ["....~...", ".S..~...", "..#.~S..", "...S....", "..S~.#..", "...~..S.", "...~...."].join(""),
    soldiers: [[9, 1, 3], [10, 1, 1], [34, 1, 2], [21, 2, 2], [46, 2, 3], [45, 2, 1]]
  }
};

export function leagueOpeningSeed(stage: "training" | "promotion", generation: number, pair: number): number {
  const seed = 2 * (generation * 100_000 + pair) + (stage === "training" ? 1 : 2);
  if (!Number.isSafeInteger(seed) || !Number.isSafeInteger(generation) || generation < 0
    || !Number.isSafeInteger(pair) || pair < 0 || pair >= 100_000) throw new Error("Invalid league opening seed input.");
  return seed;
}

export function pairedLeagueJobs(options: {
  readonly maps: readonly LeagueMap[];
  readonly openings: readonly number[];
  readonly challenger: LeaguePolicy;
  readonly opponent: LeaguePolicy;
  readonly nodes: number;
  readonly maxActions: number;
}): LeagueJob[] {
  const { maps, openings, challenger, opponent, nodes, maxActions } = options;
  return maps.flatMap((map) => openings.flatMap((opening) => [
    { map, opening, first: challenger, second: opponent, nodes, maxActions },
    { map, opening, first: opponent, second: challenger, nodes, maxActions }
  ]));
}

function step(state: GameState, intent: GameIntent): GameState {
  const result = applyIntent(state, intent, `league-${state.sequence}`, terrains, units, conditions);
  if (!result.accepted) throw new Error(`Rejected intent at sequence ${state.sequence}: ${result.error.code}`);
  return result.state;
}

function sideScore(state: GameState, player: PlayerState): number {
  let value = 3 * calculateReinforcementIncome(state, player.id, terrains) + player.reinforcementPoints * 0.95;
  for (const unit of Object.values(state.units)) {
    if (unit.ownerId !== player.id) continue;
    const terrain = terrains[state.cells[unit.cellId]!.terrainId]!;
    value += unit.strength + 0.25;
    if (hasTerrainCapability(terrain, "core/survival-anchor")) value += 12;
  }
  return value;
}

function rankGreedy(state: GameState) {
  const actor = state.players[state.turn.currentPlayerId]!;
  const opponent = Object.values(state.players).find((player) => player.teamId !== actor.teamId)!;
  return getLegalIntents(state, terrains, units).map((intent) => {
    const next = step(state, intent);
    const winners = next.result?.winningTeamIds ?? [];
    const score = next.turn.phase === "finished" ? winners.length !== 1 ? 0
      : winners[0] === actor.teamId ? 1_000_000 : -1_000_000
      : sideScore(next, next.players[actor.id]!) - sideScore(next, next.players[opponent.id]!);
    return { intent, next, score };
  }).sort((a, b) => b.score - a.score);
}

function seededOpening(initial: GameState, map: LeagueMap, seed: number) {
  const digest = createHash("sha256").update(`${map}:${seed}`).digest();
  let entropy = digest.readUInt32LE();
  let state = initial;
  const openingMoves: GameIntent[] = [];
  const steps = seed === 0 ? 0 : 3 + digest[4]! % 6;
  for (let index = 0; index < steps; index++) {
    const safe = rankGreedy(state).filter(({ next }) => next.turn.phase !== "finished");
    if (!safe.length) break;
    const interesting = safe.filter(({ intent }) => intent.type === "move-unit" || intent.type === "reinforce-unit");
    const choices = interesting.length ? interesting : safe;
    entropy = (Math.imul(entropy, 1664525) + 1013904223) >>> 0;
    const choice = choices[(entropy >>> 16) % Math.min(4, choices.length)]!;
    state = choice.next;
    openingMoves.push(choice.intent);
  }
  return { state, openingMoves };
}

function decide(state: GameState, policy: LeaguePolicy, nodes: number): GameIntent | undefined {
  if (policy.kind === "greedy") return rankGreedy(state)[0]?.intent;
  return chooseAiIntent(state, terrains, units, conditions, {
    maxNodes: nodes,
    maxTimeMs: Infinity,
    ...(policy.weights ? { evaluationWeights: policy.weights } : {})
  });
}

export function runLeagueGame(job: LeagueJob): LeagueReplay {
  const { map, opening, first, second, nodes, maxActions } = job;
  if (!maps[map] || !Number.isSafeInteger(opening) || opening < 0
    || !Number.isSafeInteger(nodes) || nodes < 1 || !Number.isSafeInteger(maxActions) || maxActions < 1) {
    throw new Error("Invalid league game options.");
  }
  const start = performance.now();
  const initial = createMatchFromMapDefinition(maps[map]);
  const firstTeam = Object.values(initial.players).find((player) => player.seat === 1)!.teamId;
  const { state, openingMoves } = seededOpening(initial, map, opening);
  let current = state;
  const moves: GameIntent[] = [];

  while (current.turn.phase !== "finished" && moves.length < maxActions) {
    const player = current.players[current.turn.currentPlayerId];
    if (!player) throw new Error(`Missing current player at sequence ${current.sequence}.`);
    const intent = decide(current, player.seat === 1 ? first : second, nodes);
    if (!intent) throw new Error(`Policy returned no intent at sequence ${current.sequence}.`);
    current = step(current, intent);
    moves.push(intent);
  }

  const winners = current.result?.winningTeamIds ?? [];
  const outcome = current.turn.phase !== "finished" ? "cutoff" : winners.length !== 1 ? "draw"
    : winners[0] === firstTeam ? "first" : "second";
  return {
    map, opening, first: first.id, second: second.id, outcome, actions: moves.length,
    round: current.turn.round, openingMoves, moves, elapsedMs: Math.round(performance.now() - start)
  };
}

function runWorker(job: LeagueJob, signal: AbortSignal): Promise<LeagueReplay> {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./league-worker.mjs", import.meta.url), { workerData: job });
  return new Promise<LeagueReplay>((resolve, reject) => {
    let received = false;
    const cancel = () => {
      void worker.terminate();
      reject(signal.reason);
    };
    signal.addEventListener("abort", cancel, { once: true });
    worker.once("message", (result: LeagueReplay) => {
      received = true;
      signal.removeEventListener("abort", cancel);
      resolve(result);
    });
    worker.once("error", (error) => {
      signal.removeEventListener("abort", cancel);
      reject(error);
    });
    worker.once("exit", (code) => {
      signal.removeEventListener("abort", cancel);
      if (!received) reject(new Error(`League worker exited without a result (${code}).`));
    });
  });
}

export async function runLeagueSeries(jobs: readonly LeagueJob[], options: {
  readonly workers?: number;
  readonly onGame?: (game: LeagueReplay) => void | Promise<void>;
  readonly signal?: AbortSignal;
} = {}): Promise<LeagueReplay[]> {
  const workers = options.workers ?? 1;
  if (!Number.isSafeInteger(workers) || workers < 1) throw new Error("Invalid league worker count.");
  const cancel = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, cancel.signal]) : cancel.signal;
  signal.throwIfAborted();
  const results: LeagueReplay[] = [];
  let cursor = 0;
  async function consume() {
    while (cursor < jobs.length) {
      const index = cursor++;
      const game = await runWorker(jobs[index]!, signal);
      results[index] = game;
      await options.onGame?.(game);
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(workers, jobs.length) }, consume));
  } catch (error) {
    cancel.abort(error);
    throw error;
  }
  return results;
}
