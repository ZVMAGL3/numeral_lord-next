import { coreMatchConditionCatalog, coreUnitCatalog } from "@numeral-lord/core-content";
import { chooseAiIntent } from "@numeral-lord/game-core";
import { chooseChallengeMove } from "./ai-challenge/choose-move";
import type { AiTurnRequest, AiTurnResponse } from "./ai-match";

self.onmessage = async ({ data }: MessageEvent<AiTurnRequest>) => {
  let response: AiTurnResponse = { error: true };
  try {
    const { state, terrains } = data;
    const intent = data.challenge
      ? await chooseChallengeMove(state, terrains, data.pointSearch, data.thinkMs)
      : chooseAiIntent(state, terrains, coreUnitCatalog, coreMatchConditionCatalog, { maxNodes: 800, maxTimeMs: 320 });
    if (intent) response = { intent };
  } catch (error) {
    console.error("AI search failed", error);
  }
  self.postMessage(response);
};
