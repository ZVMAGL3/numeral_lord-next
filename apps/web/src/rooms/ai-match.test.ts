import { coreMatchConditionCatalog, coreTerrainCatalog, coreUnitCatalog, createMatchFromMapCode } from "@numeral-lord/core-content";
import { applyIntent, getLegalIntents, type GameState } from "@numeral-lord/game-core";
import { expect, it } from "vitest";
import { aiChallengeMap, canPlayAgainstAi } from "./ai-match";

it("settles the built-in challenge after the opponent loses its final stronghold", () => {
  const opening = createMatchFromMapCode(aiChallengeMap.code);
  const opponent = Object.values(opening.players).find(({ seat }) => seat === 2)!;
  const strongholds = Object.values(opening.units).filter((unit) => unit.ownerId === opponent.id
    && opening.cells[unit.cellId]?.terrainId === "core/stronghold");
  expect(canPlayAgainstAi(aiChallengeMap.definition)).toBe(true);
  expect(strongholds.length).toBeGreaterThan(0);
  const units = { ...opening.units };
  const cells = { ...opening.cells };
  for (const stronghold of strongholds) {
    delete units[stronghold.id];
    const { unitId: _occupant, ...empty } = cells[stronghold.cellId]!;
    cells[stronghold.cellId] = empty;
  }
  const state: GameState = { ...opening, units, cells };
  const intent = getLegalIntents(state, coreTerrainCatalog, coreUnitCatalog)[0]!;
  const result = applyIntent(state, intent, "ai-challenge-settlement", coreTerrainCatalog, coreUnitCatalog, coreMatchConditionCatalog);
  expect(result.accepted).toBe(true);
  if (result.accepted) {
    expect(result.state.turn.phase).toBe("finished");
    expect(result.state.result?.winningTeamIds).toEqual([opening.players[opening.turn.currentPlayerId]!.teamId]);
  }
});
