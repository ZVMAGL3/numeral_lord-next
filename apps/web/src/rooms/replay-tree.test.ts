import { coreTerrainCatalog, coreUnitCatalog } from "@numeral-lord/core-content";
import { getLegalIntents, type CellId } from "@numeral-lord/game-core";
import { describe, expect, it } from "vitest";
import { getReplayTrail, replayActionMarkKey, type ReplayActionMarkTarget } from "./replay-board-marks";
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
  setReplayActionMark,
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
  it("replays a surrender by the waiting player from match history", () => {
    const { mapCode } = createFixture();
    const replay = decodeReplayDocument(JSON.stringify({
      version: 1, mode: "pvp", mapCode, mapName: "三路口", friendlyFire: false, roomModSettings: {},
      initialSequence: 0, sequence: 1, complete: true,
      commands: [{ type: "surrender", actorId: "player-2", expectedSequence: 0, commandId: "quit" }]
    }));
    const restored = decodeReplayDocument(JSON.stringify(replay));
    const state = replayPosition(restored, "move-1");
    expect(state.turn.phase).toBe("finished");
    expect(state.result?.message).toContain("投降");
  });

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

  it("round-trips separate notes for each source and action at a shared destination", () => {
    const first = { fromCellId: "1,1" as CellId, toCellId: "2,0" as CellId, action: "move-unit" } satisfies ReplayActionMarkTarget;
    const second = { ...first, fromCellId: "2,1" as CellId };
    const attack = { ...first, action: "attack-unit" } satisfies ReplayActionMarkTarget;
    const legacy = setReplayCellMark(createFixture(), REPLAY_ROOT_ID, first.toCellId, "观察");
    expect(decodeReplayDocument(JSON.stringify(legacy)).nodes[REPLAY_ROOT_ID]?.actionMarks).toBeUndefined();
    const marked = setReplayActionMark(legacy, REPLAY_ROOT_ID, first, " 争先 ", "opportunity");
    const other = setReplayActionMark(marked, REPLAY_ROOT_ID, second, "补位", "focus");
    const both = setReplayActionMark(other, REPLAY_ROOT_ID, attack, "风险", "risk");
    const loaded = decodeReplayDocument(JSON.stringify(both));
    const saved = loaded.nodes[REPLAY_ROOT_ID]?.actionMarks;
    expect(saved).toEqual([
      { ...first, text: "争先", kind: "opportunity" },
      { ...second, text: "补位", kind: "focus" },
      { ...attack, text: "风险", kind: "risk" }
    ]);
    expect(new Set(saved?.map(replayActionMarkKey)).size).toBe(3);
    expect(loaded.nodes[REPLAY_ROOT_ID]?.cellMarks).toEqual(legacy.nodes[REPLAY_ROOT_ID]?.cellMarks);
    expect(setReplayActionMark(loaded, REPLAY_ROOT_ID, first, "争先", "opportunity")).toBe(loaded);
    const cleared = setReplayActionMark(loaded, REPLAY_ROOT_ID, first, "");
    expect(cleared.nodes[REPLAY_ROOT_ID]?.actionMarks).toEqual(saved?.slice(1));
    expect(setReplayActionMark(cleared, REPLAY_ROOT_ID, first, "")).toBe(cleared);
    expect(marked.nodes[REPLAY_ROOT_ID]?.actionMarks).toHaveLength(1);
  });

  it("validates move mark coordinates, action types, text and duplicate entries on load", () => {
    const replay = createFixture();
    const mark = { fromCellId: "1,1", toCellId: "2,0", action: "move-unit", text: "重点", kind: "focus" };
    const importMarks = (actionMarks: unknown) => decodeReplayDocument(JSON.stringify({
      ...replay, nodes: { [REPLAY_ROOT_ID]: { ...replay.nodes[REPLAY_ROOT_ID], actionMarks } }
    }));
    expect(() => importMarks([mark, mark])).toThrow("重复标记");
    expect(() => importMarks([{ ...mark, fromCellId: "-1,1" }])).toThrow("超出棋盘范围");
    expect(() => importMarks([{ ...mark, toCellId: "5,0" }])).toThrow("超出棋盘范围");
    expect(() => importMarks([{ ...mark, toCellId: "02,0" }])).toThrow("超出棋盘范围");
    expect(() => importMarks([{ ...mark, toCellId: mark.fromCellId }])).toThrow("着法标记无效");
    expect(() => importMarks([{ ...mark, action: "reinforce-unit" }])).toThrow("着法标记无效");
    expect(() => importMarks([{ ...mark, text: "   " }])).toThrow("着法标记无效");
    expect(() => importMarks([{ ...mark, text: "五个以上字" }])).toThrow("最多可用 4 个字符");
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

  it("returns the acting split unit until it can no longer continue", () => {
    const root = createFixture();
    const initial = replayPosition(root, REPLAY_ROOT_ID);
    const source = "1,1" as CellId;
    const firstDestination = "0,0" as CellId;
    const secondDestination = "1,0" as CellId;
    const unitId = initial.cells[source]!.unitId!;
    const first = appendReplayMove(root, REPLAY_ROOT_ID, { type: "move-unit", unitId, destinationId: firstDestination });
    const position = replayPositionWithTrail(first.document, first.nodeId);
    const continuingUnitId = position.state.cells[firstDestination]!.unitId!;
    expect(position.continuationUnitId).toBe(continuingUnitId);
    expect(continuingUnitId).not.toBe(unitId);
    expect(position.state.cells[source]!.unitId).toBe(unitId);

    const second = appendReplayMove(first.document, first.nodeId, {
      type: "move-unit", unitId: continuingUnitId, destinationId: secondDestination
    });
    const final = replayPositionWithTrail(second.document, second.nodeId);
    expect(final.state.cells[secondDestination]!.unitId).toBeDefined();
    expect(final.continuationUnitId).toBeNull();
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
