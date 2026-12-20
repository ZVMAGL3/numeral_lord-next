import type { GameCommand } from "./commands.js";
import type { MatchConditionCatalog, TerrainCatalog, UnitCatalog } from "./content.js";
import {
  applyCommand,
  getLegalActionDestinationIds,
  getReinforceableUnitIds,
  type CommandResult
} from "./engine.js";
import type { CellId, GameState, UnitId } from "./state.js";

/**
 * A UI-free action space for bots, simulations, servers, and training jobs.
 * The actor and sequence are derived from the state at submission time so a
 * policy only decides the game action, not client protocol bookkeeping.
 */
export type GameIntent =
  | { readonly type: "move-unit"; readonly unitId: UnitId; readonly destinationId: CellId }
  | { readonly type: "attack-unit"; readonly unitId: UnitId; readonly targetId: CellId }
  | { readonly type: "reinforce-unit"; readonly unitId: UnitId }
  | { readonly type: "end-action-phase" }
  | { readonly type: "end-reinforcement-phase" };

/** Enumerates every command the current player may legally choose right now. */
export function getLegalIntents(
  state: GameState,
  terrains: TerrainCatalog,
  units: UnitCatalog
): readonly GameIntent[] {
  const current = state.players[state.turn.currentPlayerId];
  if (!current || state.turn.phase === "finished") return [];

  if (state.turn.phase === "reinforcement") {
    const reinforcement = Array.from(getReinforceableUnitIds(state, terrains),
      unitId => ({ type: "reinforce-unit" as const, unitId }));
    return [...reinforcement, { type: "end-reinforcement-phase" }];
  }

  const intents: GameIntent[] = [];
  for (const unit of Object.values(state.units)) {
    if (unit.ownerId !== current.id) continue;
    for (const cellId of getLegalActionDestinationIds(state, unit.id, terrains, units)) {
      if (state.cells[cellId]?.unitId) intents.push({ type: "attack-unit", unitId: unit.id, targetId: cellId });
      else intents.push({ type: "move-unit", unitId: unit.id, destinationId: cellId });
    }
  }
  // Ending early is always a legitimate strategic choice.
  intents.push({ type: "end-action-phase" });
  return intents;
}

/** Applies an AI-selected intent through exactly the same validation as the web client. */
export function applyIntent(
  state: GameState,
  intent: GameIntent,
  commandId: string,
  terrains: TerrainCatalog,
  units: UnitCatalog,
  matchConditions: MatchConditionCatalog = {}
): CommandResult {
  const command = createCommandFromIntent(state, intent, commandId);
  return applyCommand(state, command, terrains, units, matchConditions);
}

export function createCommandFromIntent(state: GameState, intent: GameIntent, commandId: string): GameCommand {
  const base = {
    commandId,
    actorId: state.turn.currentPlayerId,
    expectedSequence: state.sequence
  };
  switch (intent.type) {
    case "move-unit": return { ...base, type: intent.type, unitId: intent.unitId, destinationId: intent.destinationId };
    case "attack-unit": return { ...base, type: intent.type, unitId: intent.unitId, targetId: intent.targetId };
    case "reinforce-unit": return { ...base, type: intent.type, unitId: intent.unitId };
    case "end-action-phase": return { ...base, type: intent.type };
    case "end-reinforcement-phase": return { ...base, type: intent.type };
  }
}

/** Reversible local branch of an authoritative game. A rejected command
 * does not create history. Undo never changes a live server sequence. */
export function createCommandCursor(
  initial: GameState,
  terrains: TerrainCatalog,
  units: UnitCatalog,
  conditions: MatchConditionCatalog = {}
) {
  const parents: GameState[] = [];
  let state = initial;
  function push(command: unknown): CommandResult {
    const result = applyCommand(state, command, terrains, units, conditions);
    if (result.accepted) {
      parents.push(state);
      state = result.state;
    }
    return result;
  }
  function pushIntent(intent: GameIntent, commandId: string) {
    return push(createCommandFromIntent(state, intent, commandId));
  }
  function pop() {
    const prior = parents.pop();
    if (!prior) throw new RangeError("No command to undo");
    state = prior;
    return state;
  }
  return {
    get state() { return state; },
    get depth() { return parents.length; },
    legal: () => getLegalIntents(state, terrains, units),
    push, pushIntent, pop
  };
}
