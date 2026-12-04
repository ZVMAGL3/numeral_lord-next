import type { CellId, PlayerId, UnitId } from "@numeral-lord/game-core";
import { describe, expect, it } from "vitest";
import { getReplayForkLayout } from "./replay-fork-layout";
import { addReinforcementPoint, getReinforcementVector } from "./replay-reinforcement-vector";
import { createReplayDocument, promoteReplayBranch, REPLAY_ROOT_ID, type ReplayNode } from "./replay-tree";

function makeDocument(childrenByNode: Record<string, readonly string[]>, details: Record<string, Partial<ReplayNode>> = {}) {
  const parentByNode = new Map<string, string>();
  for (const [id, children] of Object.entries(childrenByNode)) {
    for (const child of children) parentByNode.set(child, id);
  }
  const nodes = Object.fromEntries(Object.entries(childrenByNode).map(([id, children]): [string, ReplayNode] => [
    id, {
      id,
      parentId: parentByNode.get(id) ?? null,
      children,
      intent: id === REPLAY_ROOT_ID ? null : { type: "end-action-phase" },
      note: "",
      ...details[id]
    }
  ]));
  return { ...createReplayDocument({ title: "分支棋谱", mapCode: "{}" }), nodes };
}

describe("replay fork layout", () => {
  it("allocates contiguous lanes for nested subtrees and returns rows in visual order", () => {
    const document = makeDocument({
      root: ["a", "b", "c"],
      a: ["a1", "a2"], a1: ["a1a"], a1a: [], a2: ["a2a"], a2a: [],
      b: ["b1", "b2"], b1: [], b2: [],
      c: []
    });
    const layout = getReplayForkLayout(document);
    expect(layout.lanes).toBe(5);
    expect(layout.maxStep).toBe(3);
    expect(layout.nodes.map(({ node, lane, step, mainline }) => [node.id, lane, step, mainline])).toEqual([
      ["root", 0, 0, true],
      ["a", 0, 1, true], ["b", 2, 1, false], ["c", 4, 1, false],
      ["a1", 0, 2, true], ["a2", 1, 2, false], ["b1", 2, 2, false], ["b2", 3, 2, false],
      ["a1a", 0, 3, true], ["a2a", 1, 3, false]
    ]);

    const promoted = getReplayForkLayout(promoteReplayBranch(document, "b2"));
    expect(promoted.nodes.filter(({ mainline }) => mainline).map(({ node, lane }) => [node.id, lane])).toEqual([
      ["root", 0], ["b", 0], ["b2", 0]
    ]);
  });

  it("groups consecutive reinforcement while preserving annotated and branching positions", () => {
    const reinforce = {
      intent: { type: "reinforce-unit", unitId: "u1" as UnitId },
      actorId: "player-1" as PlayerId,
      sourceCellId: "1,1" as CellId
    } satisfies Partial<ReplayNode>;
    const document = makeDocument({
      root: ["first"], first: ["note"], note: ["after"], after: ["fork"], fork: ["left", "right"],
      left: ["otherActor"], otherActor: [], right: ["otherCell"], otherCell: []
    }, {
      first: reinforce, note: { ...reinforce, note: "看看加到两点的局面" }, after: reinforce, fork: reinforce,
      left: reinforce, otherActor: { ...reinforce, actorId: "player-2" as PlayerId },
      right: reinforce, otherCell: { ...reinforce, sourceCellId: "2,1" as CellId }
    });
    const layout = getReplayForkLayout(document);
    expect(layout.nodes.map(({ nodeIds, parentId, step, firstMove, lastMove }) => [nodeIds, parentId, step, firstMove, lastMove])).toEqual([
      [["root"], null, 0, 0, 0],
      [["first", "note"], "root", 1, 1, 2],
      [["after", "fork"], "note", 2, 3, 4],
      [["left"], "fork", 3, 5, 5], [["right", "otherCell"], "fork", 3, 5, 6],
      [["otherActor"], "left", 4, 6, 6]
    ]);
    expect(layout.nodes[1]?.node.note).toBe("看看加到两点的局面");
    expect(layout.nodes[2]?.node.children).toEqual(["left", "right"]);
    expect(layout.nodes[4]?.allocation).toEqual([{ cellId: "1,1", points: 1 }, { cellId: "2,1", points: 1 }]);
  });

  it("uses one sorted sparse vector for any order of placements", () => {
    const a = { cellId: "10,1" as CellId, unitId: "a" as UnitId };
    const b = { cellId: "2,2" as CellId, unitId: "b" as UnitId };
    const placements = [b, a, a];
    const vector = getReinforcementVector(placements);
    expect(vector).toEqual([{ cellId: "10,1", points: 2 }, { cellId: "2,2", points: 1 }]);
    expect(getReinforcementVector([a, b, a])).toEqual(vector);
    expect(placements.reduce<ReturnType<typeof getReinforcementVector>>((value, { cellId, unitId }) =>
      addReinforcementPoint(value, cellId, unitId), [])).toEqual(vector);
  });

  it("keeps deep linear histories in a single lane", () => {
    const length = 12_000;
    const childrenByNode: Record<string, string[]> = { root: ["1"] };
    for (let step = 1; step <= length; step++) {
      childrenByNode[step] = step === length ? [] : [String(step + 1)];
    }
    const layout = getReplayForkLayout(makeDocument(childrenByNode));
    expect(layout.lanes).toBe(1);
    expect(layout.maxStep).toBe(length);
    expect(layout.nodes).toHaveLength(length + 1);
    expect(layout.nodes.at(-1)).toMatchObject({ node: { id: String(length) }, lane: 0, step: length, mainline: true });
  });
});
