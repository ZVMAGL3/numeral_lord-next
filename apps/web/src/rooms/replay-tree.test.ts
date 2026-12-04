import { coreTerrainCatalog, coreUnitCatalog } from "@numeral-lord/core-content";
import { getLegalIntents } from "@numeral-lord/game-core";
import { describe, expect, it } from "vitest";
import {
  REPLAY_ROOT_ID,
  annotateReplayNode,
  appendReplayMove,
  appendReplayReinforcement,
  createReplayDocument,
  decodeReplayDocument,
  getReplayPath,
  promoteReplayBranch,
  pruneReplayBranch,
  replayPosition,
  validateReplayPositions
} from "./replay-tree";

function createFixture(friendlyUnits = 1) {
  return createReplayDocument({
    title: "三路口",
    mapCode: JSON.stringify({
      version: 1, id: "replay-test", name: "三路口", columns: 5, terrain: "......S.S......",
      terrainLegend: { ".": "core/plain", S: "core/stronghold" },
      requiredTerrainModIds: [],
      players: 2, teams: [1, 2], soldiers: [...[[6, 1, 3], [7, 1, 2], [1, 1, 2]].slice(0, friendlyUnits), [8, 2, 3]],
      matchConditionIds: ["core/last-team-standing"]
    })
  });
}

describe("replay tree", () => {
  it.each([2, 3])("reuses the same allocation for either order in a phase with %i points", (points) => {
    const root = createFixture(points);
    const phase = appendReplayMove(root, REPLAY_ROOT_ID, { type: "end-action-phase" });
    const phaseState = replayPosition(phase.document, phase.nodeId);
    const [left, right] = getLegalIntents(phaseState, coreTerrainCatalog, coreUnitCatalog)
      .filter((move) => move.type === "reinforce-unit");
    expect(left).toBeDefined();
    expect(right).toBeDefined();

    const first = appendReplayReinforcement(phase.document, phase.nodeId, left!);
    const outcome = appendReplayReinforcement(first.document, first.nodeId, right!);
    const noted = annotateReplayNode(outcome.document, outcome.nodeId, "这个配点保留。");
    expect(phaseState.players[phaseState.turn.currentPlayerId]?.reinforcementPoints).toBe(points);
    expect(replayPosition(noted, outcome.nodeId).turn.phase).toBe(points === 2 ? "action" : "reinforcement");

    const other = appendReplayReinforcement(noted, phase.nodeId, right!);
    const same = appendReplayReinforcement(other.document, other.nodeId, left!);
    expect(same).toEqual({ document: other.document, nodeId: outcome.nodeId, reusedAllocation: true });
    expect(same.document.nodes[same.nodeId]?.note).toBe("这个配点保留。");
    expect(same.document.nodes[other.nodeId]?.children).toEqual([]);
    const direct = appendReplayReinforcement(same.document, first.nodeId, right!);
    expect(direct).toEqual({ document: same.document, nodeId: outcome.nodeId, reusedAllocation: false });

    const different = appendReplayReinforcement(same.document, other.nodeId, right!);
    expect(different.reusedAllocation).toBe(false);
    expect(different.nodeId).not.toBe(outcome.nodeId);
    const loaded = decodeReplayDocument(JSON.stringify(different.document));
    expect(() => validateReplayPositions(loaded)).not.toThrow();
  });

  it("starts a fresh allocation in a later round", () => {
    const root = createFixture(2);
    const phase = appendReplayMove(root, REPLAY_ROOT_ID, { type: "end-action-phase" });
    const phaseState = replayPosition(phase.document, phase.nodeId);
    const [left, right] = getLegalIntents(phaseState, coreTerrainCatalog, coreUnitCatalog)
      .filter((move) => move.type === "reinforce-unit");
    const first = appendReplayReinforcement(phase.document, phase.nodeId, left!);
    const roundOne = appendReplayReinforcement(first.document, first.nodeId, right!);
    const enemyPhase = appendReplayMove(roundOne.document, roundOne.nodeId, { type: "end-action-phase" });
    const enemyEnd = appendReplayMove(enemyPhase.document, enemyPhase.nodeId, { type: "end-reinforcement-phase" });
    const nextPhase = appendReplayMove(enemyEnd.document, enemyEnd.nodeId, { type: "end-action-phase" });
    const again = appendReplayReinforcement(nextPhase.document, nextPhase.nodeId, right!);
    const roundTwo = appendReplayReinforcement(again.document, again.nodeId, left!);
    expect(replayPosition(roundTwo.document, roundTwo.nodeId).turn.round).toBe(phaseState.turn.round + 1);
    expect(roundTwo.reusedAllocation).toBe(false);
    expect(roundTwo.nodeId).not.toBe(roundOne.nodeId);
  });

  it("replays both legal variations through the engine and preserves the promoted line and notes on export", () => {
    const document = createFixture();
    const initial = replayPosition(document, REPLAY_ROOT_ID);
    const [firstMove, secondMove] = getLegalIntents(initial, coreTerrainCatalog, coreUnitCatalog)
      .filter((move) => move.type === "move-unit");
    expect(firstMove).toBeDefined();
    expect(secondMove).toBeDefined();

    const first = appendReplayMove(document, REPLAY_ROOT_ID, firstMove!);
    const second = appendReplayMove(first.document, REPLAY_ROOT_ID, secondMove!);
    const annotated = annotateReplayNode(second.document, second.nodeId, "换边观察");
    const promoted = promoteReplayBranch(annotated, second.nodeId);
    const loaded = decodeReplayDocument(JSON.stringify(promoted));
    const secondPosition = replayPosition(loaded, second.nodeId);
    expect(secondPosition.cells[secondMove!.destinationId]?.unitId).toBeDefined();
    expect(loaded.nodes[REPLAY_ROOT_ID]?.children).toEqual([second.nodeId, first.nodeId]);
    expect(getReplayPath(loaded, second.nodeId).at(-1)?.note).toBe("换边观察");
    expect(() => validateReplayPositions(loaded)).not.toThrow();
    expect(pruneReplayBranch(loaded, first.nodeId).nodes[REPLAY_ROOT_ID]?.children).toEqual([second.nodeId]);
  });

  it("rejects malformed tree links and incomplete match-history exports", () => {
    const document = createFixture();
    expect(() => decodeReplayDocument(JSON.stringify({
      ...document,
      nodes: { [REPLAY_ROOT_ID]: { ...document.nodes[REPLAY_ROOT_ID], children: [REPLAY_ROOT_ID] } }
    }))).toThrow("棋谱分支结构");
    expect(() => decodeReplayDocument(JSON.stringify({
      version: 1, mode: "ai", initialSequence: 0, sequence: 1, complete: false, commands: []
    }))).toThrow("有缺步");
  });
});
