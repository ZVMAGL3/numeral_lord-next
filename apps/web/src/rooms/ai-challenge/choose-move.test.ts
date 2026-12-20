import { readFile } from "node:fs/promises";
import { coreMatchConditionCatalog, coreTerrainCatalog, coreUnitCatalog, createMatchFromMapDefinition, createMatchFromMapCode } from "@numeral-lord/core-content";
import { applyIntent, getLegalIntents, toCellId } from "@numeral-lord/game-core";
import { expect, it, vi } from "vitest";
import { aiChallengeMap } from "../ai-match";
import { chooseChallengeMove } from "./choose-move";

it("plays both seats and both phases with the bundled Hunxiao policy", async () => {
  const bytes = await readFile(new URL("./web-policy.bin", import.meta.url));
  const fetchWeights = vi.fn(async () => new Response(new Uint8Array(bytes)));
  vi.stubGlobal("fetch", fetchWeights);
  try {
    let state = createMatchFromMapCode(aiChallengeMap.code);
    const phases = new Set<string>();
    for (let i = 0; i < 12; i++) {
      phases.add(state.players[state.turn.currentPlayerId]!.seat + "/" + state.turn.phase);
      const intent = await chooseChallengeMove(state, coreTerrainCatalog);
      expect(getLegalIntents(state, coreTerrainCatalog, coreUnitCatalog)).toContainEqual(intent);
      const result = applyIntent(state, intent!, "g2-" + i, coreTerrainCatalog, coreUnitCatalog, coreMatchConditionCatalog);
      if (!result.accepted) throw new Error("Challenge returned an illegal move");
      state = result.state;
    }
    expect(phases.size).toBe(4);
    expect(fetchWeights).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("uses the generic engine outside the standard rules", async () => {
  const root = createMatchFromMapCode(aiChallengeMap.code);
  const state = { ...root, settings: { ...root.settings, friendlyFire: true } };
  const intent = await chooseChallengeMove(state, coreTerrainCatalog);
  expect(getLegalIntents(state, coreTerrainCatalog, coreUnitCatalog)).toContainEqual(intent);
});

it("strikes with the supporting stack before risking the last anchor", async () => {
  let state = createMatchFromMapDefinition({
    version: 1, id: "ordered-assault", name: "Ordered assault", columns: 9,
    terrain: "SS" + "M".repeat(79), terrainLegend: { S: "core/stronghold", M: "core/plain" },
    requiredTerrainModIds: [], players: 2, teams: [1, 2],
    soldiers: [[0, 1, 3], [1, 2, 3], [10, 1, 2]],
    matchConditionIds: ["core/lose-all-survival-anchors", "core/last-team-standing"]
  });
  const team = state.players[state.turn.currentPlayerId]!.teamId;
  for (const index of [1, 0]) {
    const from = toCellId({ column: index, row: index });
    const move = await chooseChallengeMove(state, coreTerrainCatalog);
    expect(move).toEqual({ type: "attack-unit", unitId: state.cells[from]!.unitId, targetId: "1,0" });
    const result = applyIntent(state, move!, "strike-" + from, coreTerrainCatalog, coreUnitCatalog, coreMatchConditionCatalog);
    if (!result.accepted) throw new Error(result.error.code);
    state = result.state;
  }
  expect(state.result?.winningTeamIds).toContain(team);
});
