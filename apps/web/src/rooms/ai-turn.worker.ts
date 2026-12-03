import { coreMatchConditionCatalog, coreUnitCatalog } from "@numeral-lord/core-content";
import { chooseAiIntent } from "@numeral-lord/game-core";
import type { AiTurnRequest, AiTurnResponse } from "./ai-match";

self.onmessage = ({ data }: MessageEvent<AiTurnRequest>) => {
  let response: AiTurnResponse = { error: true };
  try {
    const { state, terrains } = data;
    const intent = chooseAiIntent(state, terrains, coreUnitCatalog, coreMatchConditionCatalog, { maxNodes: 800, maxTimeMs: 320 });
    if (intent) response = { intent };
  } catch (error) {
    console.error("AI search failed", error);
  }
  self.postMessage(response);
};
