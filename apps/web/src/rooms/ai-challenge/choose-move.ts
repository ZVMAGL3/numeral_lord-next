import { coreMatchConditionCatalog, coreUnitCatalog } from "@numeral-lord/core-content";
import { applyIntent, getLegalIntents, type GameState, type TerrainCatalog } from "@numeral-lord/game-core";
import weightsUrl from "./web-policy.bin?url";
import { encodePosition } from "./encode-position";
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
  const policy = await loadPolicy();
  const started = performance.now();
  const legal = getLegalIntents(state, terrains, coreUnitCatalog);
  if (legal.length <= 1) return legal[0];

  const team = state.players[state.turn.currentPlayerId]?.teamId;
  const safe = legal.filter((intent) => {
    const result = applyIntent(state, intent, "ai-challenge-root", terrains, coreUnitCatalog, coreMatchConditionCatalog);
    if (!result.accepted) return false;
    const winners = result.state.result?.winningTeamIds;
    return result.state.turn.phase !== "finished" || !winners?.length || winners.some((winner) => winner === team);
  });
  const restrict = safe.length > 0 && safe.length < legal.length;
  const intents = restrict ? safe : legal;
  const allowedRootKeys = restrict ? new Set(intents.map(aiIntentKey)) : undefined;
  const rootHints = new Map<string, number>();
  if (intents.length > 1) {
    const logits = policy.score(encodePosition(state, intents));
    const ordered = intents.map((intent, index) => ({ intent, logit: logits[index]! }))
      .sort((left, right) => right.logit - left.logit);
    for (const [index, { intent }] of ordered.slice(0, POLICY_HINTS.length).entries()) {
      rootHints.set(aiIntentKey(intent), POLICY_HINTS[index]!);
    }
  }
  return chooseAiIntent(state, terrains, coreUnitCatalog, coreMatchConditionCatalog, {
    maxNodes: MAX_NODES,
    maxTimeMs: Math.max(1, MAX_TIME_MS - (performance.now() - started)),
    ...(allowedRootKeys ? { allowedRootKeys } : {}),
    rootHints
  });
}
