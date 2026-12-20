import { coreTerrainCatalog, coreTerrainMod, coreMatchConditionCatalog, coreUnitCatalog } from "@numeral-lord/core-content";
import { createRoamerSimulation, OutsideModel, createCommandCursor, type GameState, type TerrainCatalog } from "@numeral-lord/game-core";
import { chooseAiIntent as genericSearch } from "./search";
import weightsUrl from "./web-policy.bin?url";
import { BOARD_COLUMNS, BOARD_ROWS, encodePosition } from "./encode-position";
import { createHexPolicy } from "./policy";
import { aiIntentKey, chooseAiIntent } from "./tree/choose.js";

const MAX_NODES = 2_400;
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
  let started = performance.now();
  const branch = createCommandCursor(state, terrains, coreUnitCatalog, coreMatchConditionCatalog);
  const legal = branch.legal();
  if (legal.length <= 1) return legal[0];

  const team = state.players[state.turn.currentPlayerId]?.teamId;
  const safe = legal.filter((intent) => {
    const result = branch.pushIntent(intent, "ai-challenge-root");
    if (!result.accepted) return false;
    branch.pop();
    const winners = result.state.result?.winningTeamIds;
    return result.state.turn.phase !== "finished" || !winners?.length || winners.some((winner) => winner === team);
  });
  const restrict = safe.length > 0 && safe.length < legal.length;
  const intents = restrict ? safe : legal;
  const allowedRootKeys = restrict ? new Set(intents.map(aiIntentKey)) : undefined;
  const rootHints = new Map<string, number>();
  const options = () => ({
    maxNodes: MAX_NODES,
    maxTimeMs: Math.max(1, MAX_TIME_MS - (performance.now() - started)),
    ...(allowedRootKeys ? { allowedRootKeys } : {}),
    rootHints
  });
  const fallback = () => genericSearch(state, terrains, coreUnitCatalog, coreMatchConditionCatalog, options());
  if (state.board.columns !== BOARD_COLUMNS || state.board.rows !== BOARD_ROWS) return fallback();
  for (const id of new Set(Object.values(state.cells).map(cell => cell.terrainId))) {
    if (JSON.stringify(terrains[id]?.capabilities) !== JSON.stringify(coreTerrainCatalog[id]?.capabilities)) {
      return fallback();
    }
  }
  try {
    createRoamerSimulation(state, { patterns: coreTerrainMod.spatialPatterns ?? [], rules: coreTerrainMod.rules ?? [] });
  } catch (error) {
    if (!(error instanceof OutsideModel)) throw error;
    return fallback();
  }
  if (intents.length > 1) {
    const loading = performance.now();
    const policy = await loadPolicy();
    started += performance.now() - loading;
    const logits = policy.score(encodePosition(state, intents));
    const ordered = intents.map((intent, index) => ({ intent, logit: logits[index]! }))
      .sort((left, right) => right.logit - left.logit);
    for (const [index, { intent }] of ordered.slice(0, POLICY_HINTS.length).entries()) {
      rootHints.set(aiIntentKey(intent), POLICY_HINTS[index]!);
    }
  }
  try {
    return chooseAiIntent(state, terrains, coreUnitCatalog, coreMatchConditionCatalog, options());
  } catch (error) {
    if (!(error instanceof OutsideModel)) throw error;
    return fallback();
  }
}
