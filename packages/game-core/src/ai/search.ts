import {
  getMatchTerrainCapability, getUnitCapability, hasTerrainCapability,
  type MatchConditionCatalog, type TerrainCatalog, type UnitCatalog
} from "../content.js";
import { canCounterattack, getPoweredUnitIds } from "../engine.js";
import { getHexNeighbours, toCellId } from "../hex.js";
import { applyIntent, getLegalIntents, type GameIntent } from "../simulation.js";
import type { CellId, GameState, PlayerId, TeamId } from "../state.js";
import { createAiEvaluator, type AiEvaluationWeights } from "./evaluation.js";

export interface AiSearchOptions {
  /** Maximum number of candidate commands applied by the search. */
  readonly maxNodes?: number;
  /** Soft deadline in milliseconds. An individual engine transition runs to completion. */
  readonly maxTimeMs?: number;
  /** Offline self-play can compare scoring profiles at identical search budgets. */
  readonly evaluationWeights?: Partial<AiEvaluationWeights>;
}

interface Search {
  readonly terrains: TerrainCatalog;
  readonly units: UnitCatalog;
  readonly conditions: MatchConditionCatalog;
  readonly evaluate: ReturnType<typeof createAiEvaluator>;
  readonly neighbors: Map<CellId, readonly CellId[]>;
  readonly deadline: number;
  readonly nodeLimit: number;
  nodes: number;
}

interface Line {
  readonly state: GameState;
  readonly first: GameIntent;
  readonly score: number;
  readonly length: number;
}

interface Reply {
  readonly line: Line;
  readonly team: TeamId;
  readonly turn: GameState;
  readonly ownScore: number;
  score: number;
  forcedDamage?: number;
  damage: number;
  frontier: GameState[];
}

const END_ACTION: GameIntent = { type: "end-action-phase" };
const END_REINFORCEMENT: GameIntent = { type: "end-reinforcement-phase" };
const COMMAND_COST = 0.045;

/**
 * Pursue several plans through the acting seat's action and reinforcement phases,
 * then probe the next seat's best replies to the leading plans.
 */
export function chooseAiIntent(
  state: GameState,
  terrains: TerrainCatalog,
  units: UnitCatalog,
  matchConditions: MatchConditionCatalog = {},
  options: AiSearchOptions = {}
): GameIntent | undefined {
  const started = performance.now();
  const legal = getLegalIntents(state, terrains, units);
  const current = state.players[state.turn.currentPlayerId];
  if (!current || legal.length <= 1) return legal[0];

  const timeLimit = nonnegative(options.maxTimeMs, 190);
  const search: Search = {
    terrains,
    units,
    conditions: matchConditions,
    evaluate: createAiEvaluator(state, terrains, units, options.evaluationWeights),
    neighbors: new Map(),
    deadline: started + timeLimit,
    nodeLimit: Math.max(1, Math.floor(nonnegative(options.maxNodes, 480))),
    nodes: 0
  };
  const rootLimit = Math.ceil(search.nodeLimit * 0.36);
  const ownLimit = Math.ceil(search.nodeLimit * 0.52);
  const ownDeadline = started + timeLimit * 0.52;
  const bestByFirst = new Map<GameIntent, Line>();
  for (const intent of orderIntents(search, state, legal)) {
    if (search.nodes > 0 && !hasTime(search, rootLimit, ownDeadline)) break;
    const next = advance(search, state, intent);
    if (!next) continue;
    if (isWin(next, current.teamId)) return intent;
    bestByFirst.set(intent, makeLine(search, next, intent, current.teamId, 1));
  }

  let beam = bestLines([...bestByFirst.values()], 7);
  for (let depth = 2; beam.length > 0 && depth <= 7 && hasTime(search, ownLimit, ownDeadline); depth += 1) {
    const continuations: Line[] = [];
    for (const line of beam) {
      if (!sameTurn(state, line.state)) continue;
      const limit = Math.min(ownLimit, search.nodes + 11);
      const candidates = expansionIntents(search, line.state, 11);
      for (const intent of candidates) {
        if (!hasTime(search, limit, ownDeadline)) break;
        const next = advance(search, line.state, intent);
        if (!next) continue;
        if (isWin(next, current.teamId)) return line.first;
        const continuation = makeLine(search, next, line.first, current.teamId, depth);
        const best = bestByFirst.get(line.first);
        if (!best || continuation.score > best.score) bestByFirst.set(line.first, continuation);
        if (sameTurn(state, next)) continuations.push(continuation);
      }
    }
    beam = bestLines(continuations, 7);
  }

  const ranked = [...bestByFirst.values()].sort(byScore);
  const best = ranked[0];
  if (!best) return state.turn.phase === "action" ? END_ACTION : END_REINFORCEMENT;
  if (ranked.length === 1 || !hasTime(search, search.nodeLimit)) return best.first;

  const finalists = ranked.slice(0, 4);
  const pass = ranked.find((line) => isPhaseEnd(line.first));
  if (pass && !finalists.includes(pass)) finalists[finalists.length - 1] = pass;

  const replies: Reply[] = [];
  for (const line of finalists) {
    const handoff = reachNextTurn(search, state, line.state, current.teamId);
    if (!handoff) return best.first;
    const team = handoff.players[handoff.turn.currentPlayerId]?.teamId ?? current.teamId;
    const ownScore = search.evaluate(handoff, current.teamId);
    if (isWin(handoff, current.teamId)) return line.first;
    replies.push({
      line,
      team,
      turn: handoff,
      ownScore,
      score: search.evaluate(handoff, team),
      damage: 0,
      frontier: team === current.teamId || handoff.turn.phase === "finished" ? [] : [handoff]
    });
  }

  let selected = selectAfterReplies(replies) ?? best.first;
  for (let depth = 1; depth <= 7 && hasTime(search, search.nodeLimit); depth += 1) {
    const active = replies.filter((reply) => reply.frontier.length > 0);
    if (active.length === 0) break;
    // Each probe gives all remaining plans an equally deep look at a reply.
    if (!expandReplies(search, active, current.teamId, depth)) {
      return selectAfterReplies(replies) ?? selected;
    }
    selected = selectAfterReplies(replies) ?? selected;
  }
  return selected;
}

function nonnegative(value: number | undefined, fallback: number): number {
  return value === undefined || Number.isNaN(value) ? fallback : Math.max(0, value);
}

function advance(search: Search, state: GameState, intent: GameIntent): GameState | undefined {
  search.nodes += 1;
  const result = applyIntent(state, intent, "ai-search", search.terrains, search.units, search.conditions);
  return result.accepted ? result.state : undefined;
}

function hasTime(search: Search, limit: number, deadline = search.deadline): boolean {
  return search.nodes < limit && performance.now() < deadline;
}

function sameTurn(start: GameState, state: GameState): boolean {
  return state.turn.phase !== "finished" && state.turn.currentPlayerId === start.turn.currentPlayerId
    && state.turn.round === start.turn.round;
}

function isWin(state: GameState, team: TeamId): boolean {
  return state.result?.winningTeamIds.includes(team) ?? false;
}

function byScore(left: Line, right: Line): number {
  return right.score - left.score;
}

function isPhaseEnd(intent: GameIntent): intent is Extract<GameIntent, { type: "end-action-phase" | "end-reinforcement-phase" }> {
  return intent.type === "end-action-phase" || intent.type === "end-reinforcement-phase";
}

function makeLine(search: Search, state: GameState, first: GameIntent, team: TeamId, length: number): Line {
  return { state, first, length, score: search.evaluate(state, team) - (length - 1) * COMMAND_COST };
}

function expansionIntents(search: Search, state: GameState, width: number): readonly GameIntent[] {
  const legal = getLegalIntents(state, search.terrains, search.units);
  if (legal.length <= width) return legal;
  const actions = orderIntents(search, state, legal).slice(0, width - 1);
  return [...actions, state.turn.phase === "action" ? END_ACTION : END_REINFORCEMENT];
}

function neighborsOf(search: Search, state: GameState, id: CellId): readonly CellId[] {
  const cached = search.neighbors.get(id);
  if (cached) return cached;
  const cell = state.cells[id];
  const neighbors = cell ? getHexNeighbours(cell.coordinate, state.board).map(toCellId) : [];
  search.neighbors.set(id, neighbors);
  return neighbors;
}

function orderIntents(search: Search, state: GameState, legal: readonly GameIntent[]): GameIntent[] {
  const currentTeam = state.players[state.turn.currentPlayerId]?.teamId;
  const powered = state.turn.phase === "action" ? getPoweredUnitIds(state, search.terrains) : undefined;
  const isHostile = (owner: PlayerId) => {
    const player = state.players[owner];
    return player !== undefined && player.teamId !== currentTeam && player.seat > 0;
  };
  return legal.map((intent) => {
    if (isPhaseEnd(intent)) return { intent, priority: -100 };
    let priority = 0;
    if (intent.type === "attack-unit") {
      const targetCell = state.cells[intent.targetId];
      const target = targetCell?.unitId ? state.units[targetCell.unitId] : undefined;
      if (target && targetCell) {
        const attacker = state.units[intent.unitId];
        const strength = attacker?.strength ?? 0;
        const definition = attacker ? search.units[attacker.definitionId] : undefined;
        const advances = definition && getUnitCapability(definition, "core/attack")?.config?.movesIntoTarget !== false;
        const decay = definition && getUnitCapability(definition, "core/action-strength-decay")?.config?.amount;
        const forward = advances && powered?.has(intent.unitId)
          ? strength - (typeof decay === "number" && decay > 0 ? decay : 1) : strength;
        const capture = forward >= target.strength;
        const counter = canCounterattack(state, target.id, search.terrains, search.units);
        const terrain = search.terrains[targetCell.terrainId];
        const anchor = terrain && hasTerrainCapability(terrain, "core/survival-anchor") ? 14 : 0;
        if (isHostile(target.ownerId)) {
          priority = 13 + anchor + (capture ? 10 : counter ? -3 : 4) + Math.min(forward, target.strength, 12);
        } else if ((state.players[target.ownerId]?.seat ?? 0) <= 0) {
          priority = 2 + anchor + (capture ? 6 : 0) + Math.min(forward, 3);
        } else {
          priority = -10;
        }
      }
    } else {
      const unit = state.units[intent.unitId];
      const id = intent.type === "move-unit" ? intent.destinationId : unit?.cellId;
      const cell = id ? state.cells[id] : undefined;
      if (cell && unit) {
        const terrain = search.terrains[cell.terrainId];
        let approach = 0;
        let lockedOnArrival = false;
        const definition = search.units[unit.definitionId];
        const attack = definition && getUnitCapability(definition, "core/attack");
        const decays = powered?.has(unit.id) && attack?.config?.movesIntoTarget !== false;
        const forward = unit.strength - (decays ? 2 : 0);
        for (const neighborId of neighborsOf(search, state, cell.id)) {
          const neighbor = state.cells[neighborId];
          const occupant = neighbor?.unitId ? state.units[neighbor.unitId] : undefined;
          if (!neighbor || !occupant || !isHostile(occupant.ownerId)) continue;
          priority += 4;
          const targetTerrain = search.terrains[neighbor.terrainId];
          if (!targetTerrain) continue;
          if (hasTerrainCapability(targetTerrain, "core/adjacent-hostile-exhaustion")) lockedOnArrival = true;
          if (attack && forward >= occupant.strength) {
            const source = hasTerrainCapability(targetTerrain, "core/power-source");
            const connected = powered?.has(occupant.id) ?? false;
            approach = Math.max(approach, (source ? 9 : connected ? 6 : 3) + Math.min(forward - occupant.strength, 5));
          }
        }
        if (terrain && intent.type === "move-unit") {
          if (!lockedOnArrival) priority += approach;
          if (hasTerrainCapability(terrain, "core/power-source")) priority += 10;
          const income = getMatchTerrainCapability(state, terrain, "core/income-source")?.config?.amount;
          if (typeof income === "number") priority += Math.min(income, 5);
        }
        priority += Math.min(3, unit.strength * 0.1);
      }
    }
    return { intent, priority };
  }).sort((left, right) => right.priority - left.priority).map(({ intent }) => intent);
}

function bestLines(lines: Line[], width: number): Line[] {
  const ordered = lines.sort(byScore);
  const chosen: Line[] = [];
  const alternatives: Line[] = [];
  const firsts = new Set<GameIntent>();
  const positions = new Set<string>();
  for (const line of ordered) {
    const signature = positionKey(line.state);
    if (positions.has(signature)) continue;
    positions.add(signature);
    if (firsts.has(line.first)) alternatives.push(line);
    else chosen.push(line);
    firsts.add(line.first);
    if (chosen.length === width) return chosen;
  }
  return [...chosen, ...alternatives.slice(0, width - chosen.length)];
}

function positionKey(state: GameState): string {
  return JSON.stringify([
    state.turn.phase,
    state.turn.currentPlayerId,
    state.turn.round,
    Object.values(state.players).map((player) => player.reinforcementPoints),
    Object.entries(state.turn.counterattacksUsed).sort(),
    [...state.turn.exhaustedUnitIds].sort(),
    Object.values(state.units).map((unit) =>
      JSON.stringify([unit.id, unit.cellId, unit.ownerId, unit.definitionId, unit.strength, unit.markers])
    ).sort()
  ]);
}

function reachNextTurn(search: Search, start: GameState, position: GameState, team: TeamId): GameState | undefined {
  let state = position;
  if (sameTurn(start, state) && state.turn.phase === "action") {
    if (!hasTime(search, search.nodeLimit)) return undefined;
    const next = advance(search, state, END_ACTION);
    if (!next) return undefined;
    state = next;
  }
  if (sameTurn(start, state) && state.turn.phase === "reinforcement") {
    if (!hasTime(search, search.nodeLimit)) return undefined;
    let handoff = advance(search, state, END_REINFORCEMENT);
    if (!handoff) return undefined;
    let bestScore = search.evaluate(handoff, team);
    // Include consecutive reinforcement when forecasting a defense. Keep
    // most of the remaining nodes available for the actual hostile reply.
    for (let allocation = 0; allocation < 2 && sameTurn(start, state); allocation += 1) {
      let nextAllocation: GameState | undefined;
      for (const intent of expansionIntents(search, state, 4)) {
        if (!hasTime(search, search.nodeLimit - 48)) break;
        if (intent.type !== "reinforce-unit") continue;
        const reinforced = advance(search, state, intent);
        if (!reinforced) continue;
        const committed = sameTurn(start, reinforced)
          ? advance(search, reinforced, END_REINFORCEMENT) : reinforced;
        if (!committed) continue;
        const score = search.evaluate(committed, team);
        if (score <= bestScore) continue;
        handoff = committed;
        bestScore = score;
        nextAllocation = reinforced;
      }
      if (!nextAllocation) break;
      state = nextAllocation;
    }
    return handoff;
  }
  return state;
}

function selectAfterReplies(replies: Reply[]): GameIntent | undefined {
  let best: Reply | undefined;
  let bestScore = -Infinity;
  for (const reply of replies) {
    const score = reply.ownScore + (reply.forcedDamage ?? reply.damage) - (reply.line.length - 1) * COMMAND_COST;
    if (score > bestScore) {
      best = reply;
      bestScore = score;
    }
  }
  return best?.line.first;
}

function expandReplies(search: Search, replies: Reply[], ownTeam: TeamId, depth: number): boolean {
  const branchSize = depth === 1 ? 14 : 7;
  const completed = new Map<Reply, number>();
  for (const reply of replies) {
    const lines: Line[] = [];
    let damage = reply.damage;
    for (const position of reply.frontier) {
      const width = position.turn.phase === "reinforcement" ? Math.min(5, branchSize) : branchSize;
      for (const intent of expansionIntents(search, position, width)) {
        if (!hasTime(search, search.nodeLimit)) return false;
        const next = advance(search, position, intent);
        if (!next) continue;
        const line = makeLine(search, next, intent, reply.team, depth);
        if (line.score > reply.score) {
          reply.score = line.score;
          damage = Math.min(0, search.evaluate(next, ownTeam) - reply.ownScore);
        }
        if (isWin(next, reply.team)) {
          reply.forcedDamage = Math.min(0, search.evaluate(next, ownTeam) - reply.ownScore);
          break;
        }
        if (sameTurn(reply.turn, next)) lines.push(line);
      }
      if (reply.forcedDamage !== undefined) break;
    }
    reply.frontier = reply.forcedDamage === undefined ? bestLines(lines, 2).map((line) => line.state) : [];
    completed.set(reply, damage);
  }
  for (const [reply, damage] of completed) reply.damage = damage;
  return true;
}
