import { parseMapCode, type MapDefinition } from "@numeral-lord/core-content";
import type { GameIntent, GameState, TerrainCatalog } from "@numeral-lord/game-core";
import type { ConfiguredMap } from "../maps/map-library";
import challengeMap from "./ai-challenge-map.json";

const challengeCode = JSON.stringify(challengeMap);
export const aiChallengeMap: ConfiguredMap = {
  code: challengeCode,
  definition: parseMapCode(challengeCode),
  isDefault: true
};

export function canPlayAgainstAi(map: MapDefinition): boolean {
  return map.players === 2 && map.teams[0] !== map.teams[1]
    && map.soldiers.some(([, seat]) => seat === 1)
    && map.soldiers.some(([, seat]) => seat === 2);
}

export interface AiTurnRequest {
  readonly state: GameState;
  readonly terrains: TerrainCatalog;
  readonly challenge: boolean;
  readonly pointSearch?: boolean;
  readonly thinkMs?: number;
}

export type AiTurnResponse = { readonly intent: GameIntent } | { readonly error: true };
