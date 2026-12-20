import { coreTerrainCatalog, coreTerrainMod, coreMatchConditionCatalog, coreUnitCatalog } from "@numeral-lord/core-content";
import { createRoamerSimulation, OutsideModel, createCommandCursor, type GameState, type TerrainCatalog } from "@numeral-lord/game-core";
import { createTurnQueue, type TurnPlan } from "./turn-queue";
import { findFinish } from "./finish-turn";
import { aiIntentKey, chooseAiIntent as genericSearch } from "./search";
import weightsUrl from "./web-policy.bin?url";
import { BOARD_COLUMNS, BOARD_ROWS, encodePosition } from "./encode-position";
import { createHexPolicy } from "./policy";
import { chooseAiIntent } from "./tree/choose.js";
import pointUrl from "./rust/point.wasm?url&inline";
import { loadGraph, solveRoots, type Graph } from "./rust/graph";

let graph: Graph | undefined;
const queue = createTurnQueue();
const legacyMemory = new Map<string, unknown>();
let policyPromise: Promise<ReturnType<typeof createHexPolicy>> | undefined;

function loadPolicy() {
  policyPromise ??= fetch(weightsUrl).then((response) => {
    if (!response.ok) throw new Error(`Could not load challenge AI weights (${response.status})`);
    return response.arrayBuffer();
  }).then(createHexPolicy).catch((error: unknown) => {
    policyPromise = undefined;
    throw error;
  });
  return policyPromise;
}

export async function chooseChallengeMove(state: GameState, terrains: TerrainCatalog, points = true, thinkMs = 5000) {
  const queued = points ? undefined : queue.take(state, terrains);
  if (queued) return queued;
  const maxTime = Math.min(thinkMs, points ? 15_000 : 750);
  const started = performance.now();
  const branch = createCommandCursor(state, terrains, coreUnitCatalog, coreMatchConditionCatalog);
  const legal = branch.legal();
  if (legal.length <= 1) return legal[0];
  if (points && maxTime < 100 && state.turn.phase === "reinforcement")
    return legal.find(m => m.type === "reinforce-unit") ?? legal[0];
  if (maxTime < 100) return legal.find(m => m.type === "end-action-phase" || m.type === "end-reinforcement-phase") ?? legal[0];

  const team = state.players[state.turn.currentPlayerId]?.teamId;
  const safe = [];
  const checked = new Map<string, GameState>();
  for (const intent of legal) {
    const result = branch.pushIntent(intent, "ai-challenge-root");
    if (!result.accepted) continue;
    branch.pop();
    checked.set(JSON.stringify(intent), result.state);
    const winners = result.state.result?.winningTeamIds;
    if (team && winners?.includes(team)) return intent;
    if (result.state.turn.phase !== "finished" || !winners?.length) safe.push(intent);
  }
  if (safe.length === 1) return safe[0];
  let tacticalNodes = 0;
  const restrict = safe.length > 0 && safe.length < legal.length;
  const intents = restrict ? safe : legal;
  const allowedRootKeys = restrict ? new Set(intents.map(aiIntentKey)) : undefined;
  const rootHints = new Map<string, number>();
  const options = () => ({
    maxNodes: 12_000 - tacticalNodes,
    maxTimeMs: Math.max(1, maxTime - (performance.now() - started)),
    ...(allowedRootKeys ? { allowedRootKeys } : {}),
    ...(!points ? { rootHints } : {})
  });
  const fallback = () => points ? (intents.find(m => m.type === "reinforce-unit") ?? intents[0]) : genericSearch(state, terrains, coreUnitCatalog, coreMatchConditionCatalog, { ...options(), maxNodes: 2400 });
  if (state.board.columns !== BOARD_COLUMNS || state.board.rows !== BOARD_ROWS) return fallback();
  for (const id of new Set(Object.values(state.cells).map(cell => cell.terrainId))) {
    if (JSON.stringify(terrains[id]?.capabilities) !== JSON.stringify(coreTerrainCatalog[id]?.capabilities)) {
      return fallback();
    }
  }
  let sim: ReturnType<typeof createRoamerSimulation>;
  try {
    sim = createRoamerSimulation(state, { patterns: coreTerrainMod.spatialPatterns ?? [], rules: coreTerrainMod.rules ?? [] });
    if (points) {
      try {
        graph ??= await loadGraph(pointUrl);
        const keys = intents.map(m => sim.key(state, m));
        const actor = state.players[state.turn.currentPlayerId]!;
        const side = Object.values(state.players).some(p => p.seat < actor.seat) ? -1 : 1;
        const result = solveRoots(graph, sim, keys, started + maxTime, 120_000, Infinity, side);
        if (!result) return fallback();
        const win = result.scores.indexOf(1);
        if (win >= 0) return intents[win];
        // Unknowns are tied. Prefer a concrete command to passing when
        // neither has a proof. No material score or sampled candidate set.
        const unknown = intents.filter((_, i) => result.scores[i] === 0);
        return unknown.find(m => "unitId" in m) ?? unknown[0] ?? intents[0];
      } catch (error) {
        graph = undefined;
        console.warn("Point graph unavailable, returning a legal command", error);
        return fallback();
      }
    }
    if (state.turn.phase === "action") {
      const result = findFinish(sim, Math.min(started + maxTime, performance.now() + 24), 320);
      tacticalNodes = result.nodes;
      if (result.line && team) {
        const codes = result.line.map(key => {
          const [, from, to] = key.split("|");
          return sim.cells.findIndex(c => c === from) * sim.cells.length + sim.cells.findIndex(c => c === to);
        });
        queue.prepare(state, terrains, { moves: codes, buys: [], winner: 1 }, [], checked);
        const first = queue.take(state, terrains);
        if (first) return first;
      }
    }
  } catch (error) {
    if (!(error instanceof OutsideModel)) throw error;
    return fallback();
  }
  if (!points && intents.length > 1) {
    const policy = await loadPolicy().catch(() => undefined);
    const logits = policy?.score(encodePosition(state, intents));
    if (logits) {
      const peak = Math.max(...logits);
      const total = logits.reduce((sum, x) => sum + Math.exp(x - peak), 0);
      for (const [i, intent] of intents.entries())
        rootHints.set(aiIntentKey(intent), Math.exp(logits[i]! - peak) / total);
    }
  }
  try {
    const params = {
      ...options(), memory: legacyMemory, legal: intents,
      onPlan: (plan: TurnPlan, alternatives: TurnPlan[]) => queue.prepare(state, terrains, plan, alternatives, checked)
    };
    const first = chooseAiIntent(state, terrains, coreUnitCatalog, coreMatchConditionCatalog, params);
    return queue.take(state, terrains) ?? first;
  } catch (error) {
    if (!(error instanceof OutsideModel)) throw error;
    return fallback();
  }
}
