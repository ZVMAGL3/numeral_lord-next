import { coreUnitCatalog, coreMatchConditionCatalog } from "@numeral-lord/core-content";
import { applyIntent, type GameIntent, type GameState, type TerrainCatalog } from "@numeral-lord/game-core";

export interface TurnPlan {
  readonly moves: readonly number[];
  readonly buys: readonly number[];
  readonly winner: number;
}

// Each worker owns one queue. Compile cell indices through the official
// engine so split stacks, new unit IDs and automatic phase changes are real.
export function createTurnQueue() {
  let queue: { expected: string; intent: GameIntent }[] = [];
  let catalog = "";
  function take(state: GameState, terrains: TerrainCatalog) {
    const next = queue.shift();
    if (next && next.expected === JSON.stringify(state) && catalog === JSON.stringify(terrains))
      return next.intent;
    queue = [];
    return undefined;
  }
  function prepare(state: GameState, terrains: TerrainCatalog, plan: TurnPlan) {
    queue = [];
    const pending: typeof queue = [];
    const actor = state.turn.currentPlayerId;
    const cells = Object.values(state.cells).map(c => c.id);
    let current = state;
    function add(intent: GameIntent) {
      if (current.turn.currentPlayerId !== actor || current.result) return false;
      const result = applyIntent(current, intent, "plan-" + current.sequence, terrains, coreUnitCatalog, coreMatchConditionCatalog);
      if (!result.accepted) return false;
      pending.push({ expected: JSON.stringify(current), intent });
      current = result.state;
      return true;
    }
    for (const code of plan.moves) {
      const unitId = current.cells[cells[Math.floor(code / cells.length)]!]?.unitId;
      const target = cells[code % cells.length];
      if (!unitId || !target || !add(current.cells[target]?.unitId
        ? { type: "attack-unit", unitId, targetId: target }
        : { type: "move-unit", unitId, destinationId: target })) return;
    }
    if (plan.winner) {
      if (!current.result?.winningTeamIds.includes(state.players[actor]!.teamId)) return;
    } else {
      if (current.turn.phase === "action" && !add({ type: "end-action-phase" })) return;
      for (const index of plan.buys) {
        const unitId = current.cells[cells[index]!]?.unitId;
        if (!unitId || !add({ type: "reinforce-unit", unitId })) return;
      }
      if (current.turn.currentPlayerId === actor && !current.result && !add({ type: "end-reinforcement-phase" })) return;
    }
    catalog = JSON.stringify(terrains);
    queue = pending;
  }
  return { take, prepare };
}
