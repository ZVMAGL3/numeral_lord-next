import type { GameState, GameIntent, TerrainCatalog, UnitCatalog, MatchConditionCatalog } from "@numeral-lord/game-core";
import type { AiSearchOptions } from "../search.js";
import type { TurnPlan } from "../turn-queue";
export { aiIntentKey } from "../search.js";
export interface TurnEstimate {
  readonly intent: GameIntent;
  readonly score: number;
  readonly visits: number;
  /** Backed-up value mapped to [0,1], viewed from the root actor. */
  readonly winProbability: number;
  readonly moves: readonly number[];
  readonly buys: readonly number[];
}
export function chooseAiIntent(state: GameState, terrains: TerrainCatalog, units: UnitCatalog,
  conditions: MatchConditionCatalog, options?: Omit<AiSearchOptions, "inspect"> & { inspect?: (turns: readonly TurnEstimate[], nodes: number) => void; metrics?: (counts: Record<string, number>) => void; memory?: Map<string, unknown>; legal?: readonly GameIntent[]; onPlan?: (plan: TurnPlan, alternatives: TurnPlan[]) => void }): GameIntent | undefined;
