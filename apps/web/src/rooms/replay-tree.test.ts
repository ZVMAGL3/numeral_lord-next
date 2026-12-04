import { coreTerrainCatalog, coreUnitCatalog } from "@numeral-lord/core-content";
import { getLegalIntents } from "@numeral-lord/game-core";
import { describe, expect, it } from "vitest";
import {
  REPLAY_ROOT_ID,
  annotateReplayNode,
  appendReplayMove,
  createReplayDocument,
  decodeReplayDocument,
  getReplayPath,
  promoteReplayBranch,
  pruneReplayBranch,
  replayPosition,
  validateReplayPositions
} from "./replay-tree";

function createFixture() {
  return createReplayDocument({
    title: "三路口",
    mapCode: JSON.stringify({
      version: 1, id: "replay-test", name: "三路口", columns: 5, terrain: "......S.S......",
      terrainLegend: { ".": "core/plain", S: "core/stronghold" },
      requiredTerrainModIds: [],
      players: 2, teams: [1, 2], soldiers: [[6, 1, 3], [8, 2, 3]], matchConditionIds: ["core/last-team-standing"]
    })
  });
}

describe("replay tree", () => {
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
