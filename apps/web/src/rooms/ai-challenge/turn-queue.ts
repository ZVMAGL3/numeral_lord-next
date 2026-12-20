import { coreUnitCatalog, coreMatchConditionCatalog } from "@numeral-lord/core-content";
import { applyIntent, type GameIntent, type GameState, type TerrainCatalog } from "@numeral-lord/game-core";

export interface TurnPlan {
  readonly moves: readonly number[];
  readonly buys: readonly number[];
  readonly winner: number;
  readonly visits?: number;
  readonly value?: number;
  readonly finish?: () => void;
}

interface Node {
  state: GameState;
  children: Map<string, { intent: GameIntent; node: Node }>;
  visits: number;
  sum: number;
  finish?: () => void;
}
function node(state: GameState): Node {
  return { state, children: new Map(), visits: 0, sum: 0 };
}

// Translate the compact search trie to official commands once per shared
// prefix. Automatic phase changes need no extra command in this tree.
export function createTurnQueue() {
  let current: Node | undefined;
  let catalog = "";
  function take(state: GameState, terrains: TerrainCatalog) {
    if (!current || catalog !== JSON.stringify(terrains)) {
      current = undefined;
      return;
    }
    const actual = JSON.stringify(state);
    if (JSON.stringify(current.state) !== actual) {
      // A different legal sibling may have been executed by the caller.
      current = [...current.children.values()].find(c => JSON.stringify(c.node.state) === actual)?.node;
      if (!current) return;
    }
    const next = [...current.children.values()].filter(c => c.node.visits)
      .sort((a, b) => b.node.visits - a.node.visits || b.node.sum - a.node.sum)[0];
    if (!next) { current = undefined; return; }
    if (next.node.finish) next.node.finish();
    return next.intent;
  }

  function prepare(state: GameState, terrains: TerrainCatalog, plan: TurnPlan, alternatives: TurnPlan[] = [],
    checked?: ReadonlyMap<string, GameState>) {
    const root = node(state);
    const actor = state.turn.currentPlayerId;
    const cells = Object.values(state.cells).map(c => c.id);
    function insert(line: TurnPlan) {
      let at = root;
      const path = [at];
      function add(intent: GameIntent) {
        const before = at.state;
        if (before.turn.currentPlayerId !== actor || before.result) return false;
        const key = JSON.stringify(intent);
        let child = at.children.get(key);
        if (!child) {
          let after = at === root ? checked?.get(key) : undefined;
          if (!after) {
            const result = applyIntent(before, intent, "plan-" + before.sequence, terrains, coreUnitCatalog, coreMatchConditionCatalog);
            if (!result.accepted) return false;
            after = result.state;
          }
          child = { intent, node: node(after) };
          at.children.set(key, child);
        }
        at = child.node;
        path.push(at);
        return true;
      }
      for (const code of line.moves) {
        const unitId = at.state.cells[cells[Math.floor(code / cells.length)]!]?.unitId;
        const target = cells[code % cells.length];
        if (!unitId || !target || !add(at.state.cells[target]?.unitId
          ? { type: "attack-unit", unitId, targetId: target }
          : { type: "move-unit", unitId, destinationId: target })) return;
      }
      if (line.winner) {
        if (!at.state.result?.winningTeamIds.includes(state.players[actor]!.teamId)) return;
      } else {
        if (at.state.turn.phase === "action" && !add({ type: "end-action-phase" })) return;
        for (const index of line.buys) {
          const unitId = at.state.cells[cells[index]!]?.unitId;
          if (!unitId || !add({ type: "reinforce-unit", unitId })) return;
        }
        if (at.state.turn.currentPlayerId === actor && !at.state.result && !add({ type: "end-reinforcement-phase" })) return;
      }
      if (line.finish) at.finish = line.finish;
      const visits = Math.max(1, line.visits ?? 1);
      for (const n of path) {
        n.visits += visits;
        n.sum += visits * (line.value ?? 0);
      }
    }
    insert(plan);
    for (const other of alternatives) insert(other);
    catalog = JSON.stringify(terrains);
    current = root;
  }
  function stats() {
    return { visits: current?.visits ?? 0, branches: current?.children.size ?? 0 };
  }
  return { take, prepare, stats };
}
