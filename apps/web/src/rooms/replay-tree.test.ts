import { coreTerrainCatalog, coreUnitCatalog } from "@numeral-lord/core-content";
import { getLegalIntents, type CellId } from "@numeral-lord/game-core";
import { describe, expect, it } from "vitest";
import { getReplayTrail } from "./replay-board-marks";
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
  replayPositionWithTrail,
  setReplayCellMark,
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
  it("round-trips one custom mark per square at each position and edits it immutably", () => {
    const root = createFixture();
    const cell = "1,1" as CellId;
    const marked = setReplayCellMark(root, REPLAY_ROOT_ID, cell, " 供电⚡️ ", "focus");
    const { document, nodeId } = appendReplayMove(marked, REPLAY_ROOT_ID, { type: "end-action-phase" });
    const updated = setReplayCellMark(document, nodeId, cell, "风险", "risk");
    const loaded = decodeReplayDocument(JSON.stringify(updated));
    expect(loaded.nodes[REPLAY_ROOT_ID]?.cellMarks).toEqual([{ cellId: cell, text: "供电⚡️", kind: "focus" }]);
    expect(loaded.nodes[nodeId]?.cellMarks).toEqual([{ cellId: cell, text: "风险", kind: "risk" }]);
    expect(setReplayCellMark(loaded, nodeId, cell, "风险", "risk")).toBe(loaded);
    expect(setReplayCellMark(loaded, nodeId, cell, "支点", "opportunity").nodes[nodeId]?.cellMarks)
      .toEqual([{ cellId: cell, text: "支点", kind: "opportunity" }]);
    expect(setReplayCellMark(loaded, nodeId, cell, "").nodes[nodeId]?.cellMarks).toEqual([]);
    expect(root.nodes[REPLAY_ROOT_ID]?.cellMarks).toBeUndefined();
    expect(() => validateReplayPositions(loaded)).not.toThrow();
  });

  it("rejects duplicate, out-of-bounds and malformed manually annotated squares", () => {
    const root = createFixture();
    const mark = { cellId: "1,1", text: "重点", kind: "focus" };
    const importMarks = (cellMarks: unknown[]) => decodeReplayDocument(JSON.stringify({
      ...root, nodes: { [REPLAY_ROOT_ID]: { ...root.nodes[REPLAY_ROOT_ID], cellMarks } }
    }));
    expect(() => importMarks([mark, mark])).toThrow("重复标记");
    expect(() => importMarks([{ ...mark, cellId: "5,1" }])).toThrow("超出棋盘范围");
    expect(() => importMarks([{ ...mark, cellId: "01,1" }])).toThrow("超出棋盘范围");
    expect(() => importMarks([{ ...mark, text: "五个以上字" }])).toThrow("最多可用 4 个字符");
    expect(() => importMarks([{ ...mark, kind: "unknown" }])).toThrow("棋盘标记格式无效");
  });

  it("rebuilds the selected branch's path and follows a unit that split from a powered stack", () => {
    const root = createFixture();
    const initial = replayPosition(root, REPLAY_ROOT_ID);
    const [left, right] = getLegalIntents(initial, coreTerrainCatalog, coreUnitCatalog)
      .filter((move) => move.type === "move-unit");
    const first = appendReplayMove(root, REPLAY_ROOT_ID, left!);
    const branch = appendReplayMove(first.document, REPLAY_ROOT_ID, right!);
    const result = replayPositionWithTrail(branch.document, first.nodeId);
    const arrivalUnitId = result.state.cells[left!.destinationId]!.unitId!;
    const sourceCellId = initial.units[left!.unitId]!.cellId;
    expect(arrivalUnitId).not.toBe(left!.unitId);
    const all = getReplayTrail(result.trail);
    expect(all.map(({ cellId, kind, step }) => [cellId, kind, step])).toEqual([
      [sourceCellId, "departure", 1], [left!.destinationId, "arrival", 1]
    ]);
    expect(getReplayTrail(result.trail, { unitId: arrivalUnitId })).toEqual(all);
    expect(getReplayTrail(result.trail, { unitId: left!.unitId }).map(({ cellId }) => cellId)).toEqual([sourceCellId]);
    expect(all.some(({ cellId }) => cellId === right!.destinationId)).toBe(false);
    expect(replayPositionWithTrail(branch.document, REPLAY_ROOT_ID).trail).toEqual([]);
  });

  it("tracks the target of an unsuccessful attack without presenting it as visited by the unit", () => {
    const root = createFixture(2);
    const initial = replayPosition(root, REPLAY_ROOT_ID);
    const attack = getLegalIntents(initial, coreTerrainCatalog, coreUnitCatalog)
      .find((move) => move.type === "attack-unit");
    const { document, nodeId } = appendReplayMove(root, REPLAY_ROOT_ID, attack!);
    const { trail } = replayPositionWithTrail(document, nodeId);
    expect(getReplayTrail(trail).find(({ cellId }) => cellId === attack!.targetId)?.kind).toBe("target");
  });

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
