import type { GameState, GameIntent, TerrainCatalog, UnitCatalog, MatchConditionCatalog } from "@numeral-lord/game-core";
import type { AiSearchOptions } from "../search.js";
import type { TurnPlan } from "../turn-queue";
export { aiIntentKey } from "../search.js";
export function chooseAiIntent(state: GameState, terrains: TerrainCatalog, units: UnitCatalog,
  conditions: MatchConditionCatalog, options?: AiSearchOptions & { metrics?: (counts: Record<string, number>) => void; memory?: Map<string, unknown>; legal?: readonly GameIntent[]; onPlan?: (plan: TurnPlan, alternatives: TurnPlan[]) => void }): GameIntent | undefined;
