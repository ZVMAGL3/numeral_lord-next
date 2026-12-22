import { nextRound, purchasePoint } from "./turn-rules.js";
import { getMatchTerrainCapability, type MatchConditionCatalog, type TerrainCatalog } from "./content.js";
import { getPoweredUnitIds } from "./power.js";
import { matchesSpatialPredicate, type SpatialPredicate } from "./spatial-pattern.js";
import type { GameCommand } from "./commands.js";
import { getReinforceableUnitIds } from "./action-rules.js";
import type { GameState, PlayerId, PlayerState, TeamId } from "./state.js";
import { createDraft, writeUnits, fail, succeed, type CommandResult, asDraftState, writePlayers, removeUnit, requireTerrain, type Draft, type GameEvent } from "./transition.js";

/** Built-in fallback keeps existing maps playable without a content package. */
const DEFAULT_MATCH_CONDITIONS: MatchConditionCatalog = {
  "core/last-team-standing": {
    id: "core/last-team-standing",
    displayName: "场上仅剩一队",
    evaluate(state) {
      const surviving = new Set<TeamId>();
      for (const unit of Object.values(state.units)) {
        const player = state.players[unit.ownerId];
        if (player) surviving.add(player.teamId);
      }
      if (surviving.size > 1) return undefined;
      const winners = [...surviving];
      return {
        finish: {
          winningTeamIds: winners,
          message: `队伍 ${winners[0] ?? "无"} 获胜。`
        }
      };
    }
  }
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Predict the points awarded to a player at the start of their next turn. */
export function calculateReinforcementIncome(
  state: GameState,
  playerId: PlayerId,
  terrains: TerrainCatalog
): number {
  const powered = getPoweredUnitIds(state, terrains);
  let income = 0;
  for (const cell of Object.values(state.cells)) {
    if (!cell.unitId) continue;
    const unit = state.units[cell.unitId];
    if (!unit) continue;
    if (unit.ownerId !== playerId) continue;
    const terrain = requireTerrain(terrains, cell.terrainId);
    const source = getMatchTerrainCapability(state, terrain, "core/income-source");
    if (!source?.config) continue;
    const amount = source.config.amount;
    const requires = source.config.requires;
    const condition = source.config.condition;
    const when = source.config.when;
    // 旧版收益定义没有 when 字段时，沿用原来的“己方回合开始”时机。
    if (typeof amount !== "number" || when !== undefined && when !== "owner-turn-start") continue;
    if (requires !== undefined && requires !== "occupied" && requires !== "powered-occupant") continue;
    if (requires === "powered-occupant" && !powered.has(unit.id)) continue;
    if (condition !== undefined && (!isRecord(condition) || typeof condition.op !== "string"
      || !matchesSpatialPredicate(state, terrains, cell.id, playerId, condition as unknown as SpatialPredicate, powered))) continue;
    if (amount > 0) income += amount;
  }
  return income;
}

export function grantReinforcementIncome(
  draft: Draft,
  player: PlayerState,
  terrains: TerrainCatalog,
  events: GameEvent[]
): void {
  const income = calculateReinforcementIncome(asDraftState(draft), player.id, terrains);
  if (income > 0) {
    writePlayers(draft)[player.id] = {
      ...(draft.players[player.id] ?? player),
      reinforcementPoints: (draft.players[player.id] ?? player).reinforcementPoints + income
    };
    events.push({ type: "points-granted", message: `${player.displayName} 获得 ${income} 点收益。` });
  }
}

/** Action resolution never changes the already-calculated points of this turn. */
export function enterReinforcementPhase(draft: Draft, events: GameEvent[]): void {
  const current = draft.players[draft.turn.currentPlayerId];
  if (!current) return;
  draft.turn = { ...draft.turn, phase: "reinforcement", exhaustedUnitIds: [] };
  events.push({ type: "reinforcement-phase-started", message: `现在进入 ${current.displayName} 的加点回合。` });
}

/** Mirrors the old bonusEvent() behaviour: spending the final point advances the seat. */
export function advanceTurnIfNoReinforcementPoints(
  draft: Draft,
  terrains: TerrainCatalog,
  events: GameEvent[]
): boolean {
  const current = draft.players[draft.turn.currentPlayerId];
  if (!current || current.reinforcementPoints > 0) return false;
  events.push({ type: "reinforcement-phase-ended", message: `${current.displayName} 已用完点数，自动结束加点回合。` });
  startNextActionPhase(draft, terrains, events);
  return true;
}

/** Starts a seat's action phase and calculates that seat's points exactly once. */
export function startNextActionPhase(
  draft: Draft,
  terrains: TerrainCatalog,
  events: GameEvent[]
): void {
  const current = draft.players[draft.turn.currentPlayerId];
  const players = Object.values(draft.players).sort((left, right) => left.seat - right.seat);
  const currentIndex = players.findIndex((player) => player.id === current?.id);
  // Players whose armies have been eliminated no longer receive turns.
  const alive = new Set(Object.values(draft.units).map((unit) => unit.ownerId));
  const next = Array.from({ length: players.length }, (_, offset) =>
    players[(currentIndex + 1 + offset) % players.length]
  ).find((player) => player && alive.has(player.id));
  if (!current || !next) return;
  draft.turn = {
    phase: "action",
    currentPlayerId: next.id,
    round: nextRound(draft.turn.round, current.seat, next.seat),
    exhaustedUnitIds: [],
    counterattacksUsed: {}
  };
  grantReinforcementIncome(draft, next, terrains, events);
  events.push({ type: "turn-started", message: `现在轮到 ${next.displayName} 的行动回合。` });
}

/** Runs ordered map modules after every state transition. */
export function resolveMatchConditions(
  draft: Draft,
  terrains: TerrainCatalog,
  matchConditions: MatchConditionCatalog,
  events: GameEvent[]
): void {
  const catalog: MatchConditionCatalog = { ...DEFAULT_MATCH_CONDITIONS, ...matchConditions };
  const conditionIds = draft.state.settings.matchConditionIds ?? ["core/last-team-standing"];

  // First apply all eliminations. This lets a later last-team-standing module
  // see the actual board after a player lost every survival anchor.
  for (const conditionId of conditionIds) {
    const condition = catalog[conditionId];
    if (!condition) throw new Error(`Match condition is not registered: ${conditionId}`);
    const effect = condition.evaluate(asDraftState(draft), terrains);
    for (const playerId of effect?.eliminatePlayerIds ?? []) {
      const player = draft.players[playerId];
      const ownedUnitIds = Object.values(draft.units)
        .filter((unit) => unit.ownerId === playerId)
        .map((unit) => unit.id);
      if (!player || ownedUnitIds.length === 0) continue;
      for (const unitId of ownedUnitIds) removeUnit(draft, unitId);
      writePlayers(draft)[playerId] = { ...player, reinforcementPoints: 0 };
      events.push({ type: "player-eliminated", message: `${player.displayName} 失去全部据点，其余单位阵亡。` });
    }
  }

  for (const conditionId of conditionIds) {
    const condition = catalog[conditionId];
    if (!condition) continue;
    const effect = condition.evaluate(asDraftState(draft), terrains);
    if (!effect?.finish || draft.turn.phase === "finished") continue;
    draft.result = {
      winningTeamIds: [...effect.finish.winningTeamIds],
      ...(effect.finish.message ? { message: effect.finish.message } : {})
    };
    draft.turn = { ...draft.turn, phase: "finished" };
    events.push({
      type: "match-finished",
      message: effect.finish.message
        ?? `队伍 ${effect.finish.winningTeamIds[0] ?? "无"} 获胜。`
    });
  }
}

/** A player can concede between moves, including during another seat's turn. */
export function surrender(
  state: GameState, actorId: PlayerId, terrains: TerrainCatalog, conditions: MatchConditionCatalog
): CommandResult {
  const player = state.players[actorId];
  const army = Object.values(state.units).filter(unit => unit.ownerId === actorId);
  if (!player || !army.length) return fail(state, "invalid-command", "该玩家已出局或未参战。");

  const draft = createDraft(state);
  for (const unit of army) removeUnit(draft, unit.id);
  writePlayers(draft)[actorId] = { ...player, reinforcementPoints: 0 };
  const message = `${player.displayName} 已投降。`;
  const events: GameEvent[] = [{ type: "player-eliminated", message }];
  resolveMatchConditions(draft, terrains, conditions, events);
  const survivors = new Set(Object.values(draft.units).map(unit => unit.ownerId));
  const teams = new Set([...survivors].map(id => draft.players[id]!.teamId));
  if (draft.result || teams.size <= 1) {
    if (!draft.result) events.push({ type: "match-finished", message });
    draft.result = { winningTeamIds: draft.result?.winningTeamIds ?? [...teams], message };
    draft.turn = { ...draft.turn, phase: "finished", exhaustedUnitIds: [], counterattacksUsed: {} };
  } else if (!survivors.has(draft.turn.currentPlayerId)) {
    startNextActionPhase(draft, terrains, events);
  }
  return succeed(draft, events);
}

export function reinforceUnit(
  state: GameState,
  command: Extract<GameCommand, { type: "reinforce-unit" }>,
  terrains: TerrainCatalog,
  handoff: boolean
): CommandResult {
  const unit = state.units[command.unitId];
  if (!unit) return fail(state, "unknown-unit", "找不到要强化的单位。");
  if (unit.ownerId !== command.actorId) return fail(state, "not-unit-owner", "只能给自己的单位投入点数。");
  const player = state.players[command.actorId];
  if (!player || player.reinforcementPoints < 1) {
    return fail(state, "insufficient-points", "没有可用点数。");
  }
  if (!getReinforceableUnitIds(state, terrains).has(unit.id)) {
    return fail(state, "unit-not-powered", "游兵不能投入点数；请先连接到据点。");
  }

  const draft = createDraft(state);
  const purchase = purchasePoint(unit.strength, player.reinforcementPoints);
  writeUnits(draft)[unit.id] = { ...unit, strength: purchase.strength };
  writePlayers(draft)[player.id] = { ...player, reinforcementPoints: purchase.points };
  const events: GameEvent[] = [{
    type: "unit-reinforced",
    message: `${player.displayName} 为单位投入了 1 点。`
  }];
  if (handoff) advanceTurnIfNoReinforcementPoints(draft, terrains, events);
  return succeed(draft, events);
}

export function endActionPhase(state: GameState): CommandResult {
  const current = state.players[state.turn.currentPlayerId];
  if (!current) return fail(state, "not-current-player", "找不到当前行动玩家。");

  const draft = createDraft(state);
  const events: GameEvent[] = [
    { type: "action-phase-ended", message: `${current.displayName} 结束了行动回合。` }
  ];
  enterReinforcementPhase(draft, events);
  return succeed(draft, events);
}

export function endReinforcementPhase(state: GameState, terrains: TerrainCatalog): CommandResult {
  const current = state.players[state.turn.currentPlayerId];
  if (!current) return fail(state, "not-current-player", "找不到当前行动玩家。");

  const draft = createDraft(state);
  const events: GameEvent[] = [{ type: "reinforcement-phase-ended", message: `${current.displayName} 结束了加点回合。` }];
  startNextActionPhase(draft, terrains, events);
  return succeed(draft, events);
}
