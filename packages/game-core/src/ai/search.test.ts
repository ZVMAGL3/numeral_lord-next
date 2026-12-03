import { describe, expect, it } from "vitest";
import { createMatchFromMapDefinition, type MapDefinition } from "../../../core-content/src/map-code.js";
import { coreMatchConditionCatalog } from "../../../core-content/src/match-conditions.js";
import { coreTerrainCatalog } from "../../../core-content/src/terrains.js";
import { coreUnitCatalog } from "../../../core-content/src/units.js";
import { toCellId } from "../hex.js";
import { applyIntent, getLegalIntents, type GameIntent } from "../simulation.js";
import type { GameState } from "../state.js";
import { chooseAiIntent, type AiSearchOptions } from "./search.js";
import { createAiEvaluator } from "./evaluation.js";

function fixture(rows: string[], soldiers: MapDefinition["soldiers"]): GameState {
  return createMatchFromMapDefinition({
    version: 1,
    id: "ai-test",
    name: "AI 测试",
    columns: rows[0]!.length,
    terrain: rows.join(""),
    terrainLegend: { S: "core/stronghold", ".": "core/plain" },
    requiredTerrainModIds: [],
    matchConditionIds: ["core/lose-all-survival-anchors", "core/last-team-standing"],
    players: 2,
    teams: [1, 2],
    soldiers
  });
}

function choose(state: GameState, options: AiSearchOptions = { maxNodes: 360, maxTimeMs: Infinity }) {
  return chooseAiIntent(state, coreTerrainCatalog, coreUnitCatalog, coreMatchConditionCatalog, options);
}

function step(state: GameState, intent: GameIntent): GameState {
  const result = applyIntent(state, intent, `test-${state.sequence}`, coreTerrainCatalog, coreUnitCatalog, coreMatchConditionCatalog);
  if (!result.accepted) throw new Error(result.error.message);
  return result.state;
}

describe("competitive AI search", () => {
  it("attacks a last survival anchor to settle the match immediately", () => {
    const state = fixture(["S...S", "....."], [[0, 1, 1], [3, 1, 4], [4, 2, 2], [9, 2, 10]]);
    const intent = choose(state);
    expect(intent).toMatchObject({ type: "attack-unit", targetId: "4,0" });
    expect(step(state, intent!).result?.winningTeamIds).toEqual([state.players[state.turn.currentPlayerId]!.teamId]);
  });

  it("finds a two-attack win when neither attack can take the anchor alone", () => {
    const state = fixture(["S....", "..S..", "....."], [[0, 1, 1], [6, 1, 2], [7, 2, 4], [8, 1, 3], [13, 2, 5]]);
    const first = choose(state);
    expect(first).toMatchObject({ type: "attack-unit", targetId: "2,1" });
    const middle = step(state, first!);
    expect(middle.turn.phase).toBe("action");
    expect(middle.result).toBeUndefined();
    const last = choose(middle);
    expect(last).toMatchObject({ type: "attack-unit", targetId: "2,1" });
    expect(step(middle, last!).result?.winningTeamIds).toEqual([state.players[state.turn.currentPlayerId]!.teamId]);
  });

  it("reinforces the only survival anchor when a hostile reply can otherwise take it", () => {
    const initial = fixture(["S...", "...S"], [[0, 1, 1], [1, 2, 1], [4, 1, 2], [7, 2, 1]]);
    const reinforcement = step(initial, { type: "end-action-phase" });
    const current = reinforcement.players[reinforcement.turn.currentPlayerId]!;
    const state: GameState = {
      ...reinforcement,
      players: { ...reinforcement.players, [current.id]: { ...current, reinforcementPoints: 1 } }
    };
    const handoff = step(state, { type: "end-reinforcement-phase" });
    const opponent = getLegalIntents(handoff, coreTerrainCatalog, coreUnitCatalog)
      .find((intent) => intent.type === "attack-unit" && intent.targetId === "0,0");
    expect(opponent).toBeDefined();
    expect(step(handoff, opponent!).turn.phase).toBe("finished");

    const intent = choose(state);
    expect(intent).toEqual({
      type: "reinforce-unit",
      unitId: state.cells[toCellId({ column: 0, row: 0 })]!.unitId
    });
  });

  it("returns a legal action with a minimal budget and no action after settlement", () => {
    const state = fixture(["S...S", "....."], [[0, 1, 1], [3, 1, 4], [4, 2, 2]]);
    const intent = choose(state, { maxNodes: 1, maxTimeMs: 0 });
    expect(getLegalIntents(state, coreTerrainCatalog, coreUnitCatalog)).toContainEqual(intent);
    expect(choose(step(state, choose(state)!))).toBeUndefined();
  });

  it("values defending a supply connection that an enemy can reach and attack this turn", () => {
    const initial = fixture([".......", ".S.....", "......S", "......."], [
      [8, 1, 1], [9, 1, 1], [10, 1, 1], [11, 1, 1], [20, 2, 1], [24, 2, 3]
    ]);
    const team = initial.players[initial.turn.currentPlayerId]!.teamId;
    const reinforce = (cellId: ReturnType<typeof toCellId>) => {
      const intent: GameIntent = { type: "reinforce-unit", unitId: initial.cells[cellId]!.unitId! };
      const growth = step(initial, { type: "end-action-phase" });
      return step(step(step(growth, intent), intent), { type: "end-reinforcement-phase" });
    };
    const connection = toCellId({ column: 2, row: 1 });
    const home = toCellId({ column: 1, row: 1 });
    const exposed = reinforce(home);
    const defended = reinforce(connection);
    const enemyCanCapture = getLegalIntents(exposed, coreTerrainCatalog, coreUnitCatalog).some((move) => {
      if (move.type !== "move-unit") return false;
      const approached = step(exposed, move);
      return getLegalIntents(approached, coreTerrainCatalog, coreUnitCatalog).some((attack) =>
        attack.type === "attack-unit" && attack.targetId === connection
          && step(approached, attack).cells[connection]?.unitId !== initial.cells[connection]!.unitId);
    });
    expect(enemyCanCapture).toBe(true);
    const evaluate = createAiEvaluator(initial, coreTerrainCatalog, coreUnitCatalog);
    expect(evaluate(defended, team)).toBeGreaterThan(evaluate(exposed, team));
  });
});
