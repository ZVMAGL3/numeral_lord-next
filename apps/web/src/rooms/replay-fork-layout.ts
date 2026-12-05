import { REPLAY_ROOT_ID, type ReplayDocument, type ReplayNode } from "./replay-tree";
import { getReinforcementVector, type ReplayReinforcementVector } from "./replay-reinforcement-vector";

interface ReplayForkNode {
  readonly node: ReplayNode;
  readonly nodeIds: readonly string[];
  readonly parentId: string | null;
  readonly lane: number;
  readonly step: number;
  readonly firstMove: number;
  readonly lastMove: number;
  readonly mainline: boolean;
  readonly allocation: ReplayReinforcementVector;
}

export function getReplayForkLayout(document: ReplayDocument): {
  nodes: ReplayForkNode[];
  lanes: number;
  maxStep: number;
} {
  const rows: ReplayForkNode[][] = [];
  const pending = [{ id: REPLAY_ROOT_ID, step: 0, firstMove: 0, mainline: true }];
  let lanes = 0;
  while (pending.length) {
    const { id, step, firstMove, mainline } = pending.pop()!;
    let node = document.nodes[id]!;
    const { parentId } = node;
    const nodeIds = [id];
    const placements = [];
    if (node.intent?.type === "reinforce-unit") placements.push({ unitId: node.intent.unitId, cellId: node.sourceCellId });
    while (node.intent?.type === "reinforce-unit" && node.children.length === 1 && !node.note && !node.cellMarks?.length && !node.actionMarks?.length) {
      const child = document.nodes[node.children[0]!]!;
      if (child.intent?.type !== "reinforce-unit" || child.actorId !== node.actorId) break;
      node = child;
      nodeIds.push(node.id);
      placements.push({ unitId: child.intent.unitId, cellId: child.sourceCellId });
    }
    const lastMove = firstMove + nodeIds.length - 1;
    // A subtree starts at its first leaf's lane and uses one lane per leaf.
    // Traversing the children in order keeps their lane ranges disjoint.
    (rows[step] ??= []).push({
      node, nodeIds, parentId, lane: lanes, step, firstMove, lastMove, mainline, allocation: getReinforcementVector(placements)
    });
    if (!node.children.length) lanes++;
    for (let index = node.children.length - 1; index >= 0; index--) {
      pending.push({ id: node.children[index]!, step: step + 1, firstMove: lastMove + 1, mainline: mainline && index === 0 });
    }
  }
  return { nodes: rows.flat(), lanes, maxStep: rows.length - 1 };
}
