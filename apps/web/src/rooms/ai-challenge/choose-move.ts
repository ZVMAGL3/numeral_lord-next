import { coreTerrainCatalog, coreTerrainMod, coreMatchConditionCatalog, coreUnitCatalog } from "@numeral-lord/core-content";
import { createRoamerSimulation, OutsideModel, createCommandCursor, type GameState, type TerrainCatalog } from "@numeral-lord/game-core";
import { createTurnQueue, type TurnPlan } from "./turn-queue";
import { findFinish } from "./finish-turn";
import { chooseAiIntent as genericSearch } from "./search";
import weightsUrl from "./web-policy.bin?url";
import { BOARD_COLUMNS, BOARD_ROWS, encodePosition } from "./encode-position";
import { createHexPolicy } from "./policy";
import { aiIntentKey, chooseAiIntent } from "./tree/choose.js";

const queue = createTurnQueue();
const memory = new Map<string, unknown>();
const MAX_NODES = 12_000;
const MAX_TIME_MS = 750;
const POLICY_HINTS = [2.7, 1.6, 0.8, 0.4];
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

export async function chooseChallengeMove(state: GameState, terrains: TerrainCatalog) {
  const queued = queue.take(state, terrains);
  if (queued) return queued;
  let started = performance.now();
  const branch = createCommandCursor(state, terrains, coreUnitCatalog, coreMatchConditionCatalog);
  const legal = branch.legal();
  if (legal.length <= 1) return legal[0];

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
    maxNodes: MAX_NODES - tacticalNodes,
    maxTimeMs: Math.max(1, MAX_TIME_MS - (performance.now() - started)),
    ...(allowedRootKeys ? { allowedRootKeys } : {}),
    rootHints
  });
  const fallback = () => genericSearch(state, terrains, coreUnitCatalog, coreMatchConditionCatalog, { ...options(), maxNodes: 2400 });
  if (state.board.columns !== BOARD_COLUMNS || state.board.rows !== BOARD_ROWS) return fallback();
  for (const id of new Set(Object.values(state.cells).map(cell => cell.terrainId))) {
    if (JSON.stringify(terrains[id]?.capabilities) !== JSON.stringify(coreTerrainCatalog[id]?.capabilities)) {
      return fallback();
    }
  }
  try {
    const sim = createRoamerSimulation(state, { patterns: coreTerrainMod.spatialPatterns ?? [], rules: coreTerrainMod.rules ?? [] });
    if (state.turn.phase === "action") {
      const result = findFinish(sim, Math.min(started + MAX_TIME_MS, performance.now() + 24), 320);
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
  if (intents.length > 1) {
    const loading = performance.now();
    const policy = await loadPolicy().catch(() => undefined);
    started += performance.now() - loading;
    const logits = policy?.score(encodePosition(state, intents));
    const ordered = !logits ? [] : intents.map((intent, index) => ({ intent, logit: logits[index]! }))
      .sort((left, right) => right.logit - left.logit);
    for (const [index, { intent }] of ordered.slice(0, POLICY_HINTS.length).entries()) {
      rootHints.set(aiIntentKey(intent), POLICY_HINTS[index]!);
    }
  }
  try {
    const first = chooseAiIntent(state, terrains, coreUnitCatalog, coreMatchConditionCatalog, {
      ...options(), memory, legal: intents, onPlan: (plan: TurnPlan, alternatives) => queue.prepare(state, terrains, plan, alternatives, checked)
    });
    return queue.take(state, terrains) ?? first;
  } catch (error) {
    if (!(error instanceof OutsideModel)) throw error;
    return fallback();
  }
}
