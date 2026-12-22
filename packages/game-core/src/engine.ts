import { executeTransition, type CommandAdapter } from "./turn-rules.js";
import type { GameCommand } from "./commands.js";
import type { MatchConditionCatalog, TerrainCatalog, UnitCatalog } from "./content.js";
import type { GameState, TeamId } from "./state.js";
import { applyModRules } from "./mod-rules.js";
import { moveUnit, attackUnit } from "./actions.js";
import { finalizeCommand } from "./settlement.js";
import { getPoweredUnitIds } from "./power.js";
import { surrender, grantReinforcementIncome, reinforceUnit, endActionPhase, endReinforcementPhase, resolveMatchConditions } from "./turn.js";
import { asDraftState, createDraft, fail, type GameEvent, type CommandResult, type MatchStartResult } from "./transition.js";

export { canCounterattack, getLegalActionDestinationIds, getActionableUnitIds,
  getPotentiallyActionableUnitIds, getReinforceableUnitIds } from "./action-rules.js";
export type { GameEvent, CommandFailure, CommandResult, MatchStartResult, ActionOutcome } from "./transition.js";
export { getPoweredUnitIds, POWER_NETWORK_PATTERN } from "./power.js";
export { calculateReinforcementIncome } from "./turn.js";

export function applyCommand(
  state: GameState,
  command: unknown,
  terrains: TerrainCatalog,
  units: UnitCatalog,
  matchConditions: MatchConditionCatalog = {}
): CommandResult {
  if (!isRecord(command) || typeof command.type !== "string") {
    return fail(state, "invalid-command", "操作数据格式不正确。");
  }
  if (!isKnownCommandType(command.type)) {
    return fail(state, "unknown-command", `无法识别操作类型：${command.type}`);
  }
  if (!isWellFormedGameCommand(command)) {
    return fail(state, "invalid-command", "操作缺少必需参数或参数类型不正确。");
  }
  if (state.turn.phase === "finished") {
    return fail(state, "match-finished", "本局游戏已经结束。");
  }
  if (command.expectedSequence !== state.sequence) {
    return fail(state, "stale-command", "棋盘已更新，请按最新状态重新操作。");
  }
  if (command.type === "surrender") return surrender(state, command.actorId, terrains, matchConditions);
  if (command.actorId !== state.turn.currentPlayerId) {
    return fail(state, "not-current-player", "现在不是该玩家的行动回合。");
  }

  const context = { state, terrains, units, matchConditions };
  return executeTransition(native, context, command, state.turn.phase,
    state.players[state.turn.currentPlayerId]?.reinforcementPoints ?? 0);
}

interface Context {
  state: GameState;
  terrains: TerrainCatalog;
  units: UnitCatalog;
  matchConditions: MatchConditionCatalog;
}

const native: CommandAdapter<Context, Exclude<GameCommand, { type: "surrender" }>, CommandResult> = {
  invalid({ state }, command) {
    const messages = {
      "move-unit": "加点回合不能移动或攻击。",
      "attack-unit": "加点回合不能移动或攻击。",
      "reinforce-unit": "请先结束行动，进入加点回合。",
      "end-action-phase": "当前不是行动回合。",
      "end-reinforcement-phase": "当前不是加点回合。"
    };
    return fail(state, "wrong-phase", messages[command.type]);
  },
  action({ state, terrains, units }, command) {
    if (command.type === "move-unit") return moveUnit(state, command, terrains, units);
    if (command.type === "attack-unit") return attackUnit(state, command, terrains, units);
    throw new Error("Expected physical action");
  },
  stop: ({ state }) => endActionPhase(state),
  purchase({ state, terrains }, command, handoff) {
    if (command.type !== "reinforce-unit") throw new Error("Expected reinforcement");
    return reinforceUnit(state, command, terrains, handoff);
  },
  handoff: ({ state, terrains }) => endReinforcementPhase(state, terrains),
  settle: ({ state, terrains, units, matchConditions }, command, result) =>
    finalizeCommand(state, result, terrains, units, matchConditions, command)
};

/**
 * Commands can arrive from the network as arbitrary JSON even though trusted
 * TypeScript callers see the GameCommand union. Validate that boundary here so
 * every runtime input produces a CommandResult instead of throwing or falling
 * through the switch with `undefined`.
 */
function isWellFormedGameCommand(command: unknown): command is GameCommand {
  if (!isRecord(command)) return false;
  if (typeof command.commandId !== "string"
    || typeof command.actorId !== "string"
    || typeof command.expectedSequence !== "number"
    || !Number.isSafeInteger(command.expectedSequence)) return false;

  switch (command.type) {
    case "move-unit":
      return typeof command.unitId === "string" && typeof command.destinationId === "string";
    case "attack-unit":
      return typeof command.unitId === "string" && typeof command.targetId === "string";
    case "reinforce-unit":
      return typeof command.unitId === "string";
    case "surrender":
    case "end-action-phase":
    case "end-reinforcement-phase":
      return true;
    default:
      return false;
  }
}

function isKnownCommandType(type: string): type is GameCommand["type"] {
  return type === "surrender"
    || type === "move-unit"
    || type === "attack-unit"
    || type === "reinforce-unit"
    || type === "end-action-phase"
    || type === "end-reinforcement-phase";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Starts an already-created map state without any browser/UI dependency.
 * Map factories should create zero reinforcement points, then call this once.
 */
export function startMatch(
  state: GameState,
  terrains: TerrainCatalog,
  units: UnitCatalog,
  matchConditions: MatchConditionCatalog = {}
): MatchStartResult {
  const current = state.players[state.turn.currentPlayerId];
  if (!current || state.turn.phase !== "action") return { state, events: [] };
  const draft = createDraft(state);
  const events: GameEvent[] = [];
  grantReinforcementIncome(draft, current, terrains, events);
  events.push({ type: "turn-started", message: `现在轮到 ${current.displayName} 的行动回合。` });
  const withRules = applyModRules(state, asDraftState(draft), undefined, terrains, true,
    (current, unitId) => getPoweredUnitIds(current, terrains).has(unitId));
  const ruledDraft = createDraft(withRules);
  resolveMatchConditions(ruledDraft, terrains, matchConditions, events);
  return { state: asDraftState(ruledDraft), events };
}

/**
 * External clocks and tournament controllers end a match through game-core
 * instead of mutating UI state directly.  A wall clock is intentionally not
 * stored or ticked here, keeping simulations deterministic.
 */
export function finishMatch(
  state: GameState,
  message: string,
  winningTeamIds: readonly TeamId[] = []
): GameState {
  if (state.turn.phase === "finished") return state;
  return {
    ...state,
    sequence: state.sequence + 1,
    turn: {
      ...state.turn,
      phase: "finished",
      exhaustedUnitIds: [],
      counterattacksUsed: {}
    },
    result: { winningTeamIds, message }
  };
}
