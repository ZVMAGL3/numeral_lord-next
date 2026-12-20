import type { GameCommand } from "./commands.js";
import type { MatchConditionCatalog, TerrainCatalog, UnitCatalog } from "./content.js";
import type { GameState } from "./state.js";
import { applyModRules } from "./mod-rules.js";
import { applyPowerLossAfterTransition, getPoweredUnitIds, inheritPower } from "./power.js";
import { asDraftState, createDraft, fail, type CommandResult, type Draft, type GameEvent } from "./transition.js";
import { enterReinforcementPhase, resolveMatchConditions } from "./turn.js";
import { getLegalActionDestinationIds } from "./action-rules.js";

/** Mirrors the old reviseCombatUnit() behaviour after a successful action. */
function enterReinforcementIfNoActions(
  draft: Draft,
  terrains: TerrainCatalog,
  units: UnitCatalog,
  events: GameEvent[]
): boolean {
  if (draft.turn.phase !== "action") return false;
  if (hasAnyActionableUnit(asDraftState(draft), terrains, units)) return false;
  const current = draft.players[draft.turn.currentPlayerId];
  events.push({
    type: "action-phase-ended",
    message: `${current?.displayName ?? "当前玩家"} 已无可行动单位，自动结束行动回合。`
  });
  enterReinforcementPhase(draft, events);
  return true;
}

/** Short-circuit phase checks; callers only need to know whether one action exists. */
function hasAnyActionableUnit(state: GameState, terrains: TerrainCatalog, units: UnitCatalog): boolean {
  if (state.turn.phase !== "action") return false;
  for (const unit of Object.values(state.units)) {
    if (unit.ownerId === state.turn.currentPlayerId
      && getLegalActionDestinationIds(state, unit.id, terrains, units).length > 0) return true;
  }
  return false;
}

/**
 * Applies all state transitions shared by local UI, server validation and AI
 * simulation.  In particular, losing a source can cut a whole power network:
 * old Numeral Lord removed one point from every newly disconnected unit and
 * destroyed one-point units immediately.  This is a topology transition, not
 * a turn-end effect, so it belongs immediately after a successful command.
 */
export function finalizeCommand(
  previousState: GameState,
  result: CommandResult,
  terrains: TerrainCatalog,
  units: UnitCatalog,
  matchConditions: MatchConditionCatalog,
  command: GameCommand
): CommandResult {
  if (!result.accepted) return result;

  // Native transitions (move/attack/reinforce) are resolved first; data-only
  // Mod rules then observe that committed result and may apply deterministic
  // follow-up effects before power-loss and victory checks run.
  let ruledState: GameState;
  try {
    ruledState = applyModRules(previousState, result.state, command, terrains, false,
      (current, unitId) => getPoweredUnitIds(current, terrains).has(unitId));
  } catch {
    return fail(previousState, "mod-rule-error", "地块 Mod 规则计算失败，操作未生效。请检查地图依赖的 Mod 版本。");
  }
  const draft = createDraft(ruledState);
  const stableSupply = ruledState === result.state &&
    command.type !== "attack-unit" && command.type !== "move-unit";
  const events = [...result.events];
  const alreadyReportedExhaustion = new Set(result.state.turn.exhaustedUnitIds);
  for (const unitId of ruledState.turn.exhaustedUnitIds) {
    if (!alreadyReportedExhaustion.has(unitId) && ruledState.units[unitId]) {
      events.push({ type: "unit-exhausted", message: "单位触发地块规则，本回合失去行动力。" });
    }
  }
  // Without follow-up effects only combat can remove a previous identity.
  // A Mod may remove any unit, even during a phase or reinforcement command.
  if (command.type === "attack-unit" || ruledState !== result.state) {
    applyPowerLossAfterTransition(previousState, draft, terrains, events);
  }
  resolveMatchConditions(draft, terrains, matchConditions, events);

  // Power loss or a condition may remove the only remaining actionable unit.
  // Re-evaluate from the finished state rather than leaving the player stuck
  // in an action phase that has no legal action.
  enterReinforcementIfNoActions(draft, terrains, units, events);

  const finalState = asDraftState(draft);
  if (stableSupply) inheritPower(previousState, finalState, terrains);
  const continuation = result.outcome?.continuation;
  const outcome = continuation
    && finalState.turn.phase === "action"
    && getLegalActionDestinationIds(finalState, continuation.unitId, terrains, units).length > 0
    ? { continuation }
    : undefined;

  return {
    accepted: true,
    state: finalState,
    events,
    ...(outcome ? { outcome } : {})
  };
}
