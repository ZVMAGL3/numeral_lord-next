import {
  getMatchTerrainCapability, getTerrainCapability, getUnitCapability, hasTerrainCapability,
  type TerrainCatalog, type UnitCatalog
} from "../content.js";
import { getPoweredUnitIds } from "../engine.js";
import { getHexNeighbours, toAxialCoordinate, toCellId } from "../hex.js";
import { matchesSpatialPredicate, type SpatialPredicate } from "../spatial-pattern.js";
import type { CellId, GameState, MapCell, PlayerId, TeamId, UnitId, UnitState } from "../state.js";

export const TERMINAL_POSITION_SCORE = 1_000_000;

interface Income {
  amount: number;
  requiresPower: boolean;
  condition?: SpatialPredicate;
}

interface CellProfile {
  cell: MapCell;
  q: number;
  r: number;
  occupiable: boolean;
  conductor: boolean;
  source: boolean;
  anchor: boolean;
  income: Income;
  counterLimit?: number;
  movementEnabled: boolean;
  garrison: number;
  garrisonRequiresPower: boolean;
  neighbors: CellProfile[];
  routes: Route[];
}

interface Route {
  target: CellProfile;
  distance: number;
  prize: number;
  armyTeam?: TeamId;
}

interface UnitProfile {
  move: number;
  attackMin: number;
  attackMax: number;
  attackAdvances: boolean;
  poweredThreshold: number;
  poweredDecay: number;
  counterLimit: number;
  counterRequiresTerrain: boolean;
}

interface Piece {
  unit: UnitState;
  team?: TeamId;
  cell: CellProfile;
  powered: boolean;
  income: number;
  counterLimit: number;
  exhausted: boolean;
  mobile: boolean;
  attackForce: number;
}

interface AttackWave {
  force: number;
  largest: number;
  smallest: number;
  count: number;
}

interface TeamPosition {
  value: number;
  pieces: number;
  routes: Map<CellId, number>;
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function defenseLimit(value: unknown): number | undefined {
  if (value === "unlimited") return Infinity;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  return undefined;
}

function describeCells(root: GameState, terrains: TerrainCatalog): Map<CellId, CellProfile> {
  const cells = new Map<CellId, CellProfile>();
  for (const cell of Object.values(root.cells)) {
    const terrain = terrains[cell.terrainId];
    if (!terrain) continue;
    const { q, r } = toAxialCoordinate(cell.coordinate);
    const income = getMatchTerrainCapability(root, terrain, "core/income-source")?.config;
    const incomeCondition = income?.condition;
    const amount = typeof income?.amount === "number" && Number.isFinite(income.amount)
      && (income.when === undefined || income.when === "owner-turn-start")
      && (income.requires === undefined || income.requires === "occupied" || income.requires === "powered-occupant")
      && (incomeCondition === undefined || (incomeCondition !== null && typeof incomeCondition === "object"
        && "op" in incomeCondition && typeof incomeCondition.op === "string"))
      ? Math.max(0, income.amount) : 0;
    const counterLimit = defenseLimit(getTerrainCapability(terrain, "core/counterattack-terrain-limit")?.config?.maxPerActionPhase);
    const hasGarrisonTrigger = !root.cellTriggers
      || (root.cellTriggers[cell.id]?.leave.some(({ relationId }) => relationId === "core/departure-garrison") ?? false);
    const garrison = hasGarrisonTrigger ? getTerrainCapability(terrain, "core/departure-garrison")?.config : undefined;
    cells.set(cell.id, {
      cell, q, r,
      occupiable: hasTerrainCapability(terrain, "core/occupiable"),
      conductor: hasTerrainCapability(terrain, "core/power-conductor"),
      source: hasTerrainCapability(terrain, "core/power-source"),
      anchor: hasTerrainCapability(terrain, "core/survival-anchor"),
      income: {
        amount,
        requiresPower: income?.requires === "powered-occupant",
        ...(amount > 0 && incomeCondition ? { condition: incomeCondition as SpatialPredicate } : {})
      },
      ...(counterLimit === undefined ? {} : { counterLimit }),
      movementEnabled: getTerrainCapability(terrain, "core/terrain-movement")?.config?.enabled !== false,
      garrison: positiveInteger(garrison?.strength, 0),
      garrisonRequiresPower: garrison?.requires === "powered-occupant",
      neighbors: [], routes: []
    });
  }
  for (const cell of cells.values()) {
    for (const coordinate of getHexNeighbours(cell.cell.coordinate, root.board)) {
      const neighbour = cells.get(toCellId(coordinate));
      if (neighbour) cell.neighbors.push(neighbour);
    }
  }
  return cells;
}

/** Keep a small set of obstacle-aware routes near each cell, even on large maps. */
function addStrategicRoutes(state: GameState, cells: Map<CellId, CellProfile>): void {
  const frontier: { cell: CellProfile; route: Route }[] = [];
  const anchorsMatter = state.settings.matchConditionIds?.includes("core/lose-all-survival-anchors") ?? false;
  const targets = [...cells.values()]
    .filter((cell) => cell.occupiable)
    .map((cell) => ({
      target: cell,
      distance: 0,
      prize: (cell.source && cell.conductor ? 5 : 0) + (cell.anchor && anchorsMatter ? 2 : 0)
        + (cell.income.amount > 1 ? Math.min(5, cell.income.amount * 1.5) : 0)
    }))
    .flatMap((route): Route[] => {
      if (route.prize > 0) return [route];
      const unit = route.target.cell.unitId ? state.units[route.target.cell.unitId] : undefined;
      const armyTeam = unit ? state.players[unit.ownerId]?.teamId : undefined;
      return armyTeam ? [{ ...route, armyTeam }] : [];
    })
    .sort((left, right) => right.prize - left.prize);

  function offer(cell: CellProfile, route: Route): void {
    const limit = route.armyTeam ? 2 : 6;
    let matching = 0;
    for (const previous of cell.routes) {
      if (previous.target === route.target || (previous.armyTeam === route.armyTeam && ++matching >= limit)) return;
    }
    cell.routes.push(route);
    frontier.push({ cell, route });
  }

  for (const route of targets) offer(route.target, route);
  for (let index = 0; index < frontier.length; index++) {
    const { cell, route } = frontier[index]!;
    const longer = { ...route, distance: route.distance + 1 };
    for (const neighbor of cell.neighbors) {
      if (neighbor.occupiable && neighbor.movementEnabled) offer(neighbor, longer);
    }
  }
}

function describeUnits(units: UnitCatalog): ReadonlyMap<string, UnitProfile> {
  const profiles = new Map<string, UnitProfile>();
  for (const unit of Object.values(units)) {
    const attack = getUnitCapability(unit, "core/attack");
    const attackRange = getUnitCapability(unit, "core/attack-range")?.config;
    const decay = getUnitCapability(unit, "core/action-strength-decay")?.config;
    const attackMin = positiveInteger(attackRange?.min, 0);
    const attackMax = positiveInteger(attackRange?.max, 0);
    profiles.set(unit.id, {
      move: positiveInteger(getUnitCapability(unit, "core/move")?.config?.maxDistance, 0),
      attackMin,
      attackMax: attack && attackMin > 0 && attackMax >= attackMin ? attackMax : 0,
      attackAdvances: attack?.config?.movesIntoTarget !== false,
      poweredThreshold: positiveInteger(getUnitCapability(unit, "core/powered-action-threshold")?.config?.minimumStrength, 1),
      poweredDecay: positiveInteger(decay?.minimumStrength, 0) > 0 ? positiveInteger(decay?.amount, 1) : 1,
      counterLimit: getUnitCapability(unit, "core/counterattack")
        ? positiveInteger(getUnitCapability(unit, "core/counterattack-limit")?.config?.maxPerActionPhase, 1) : 0,
      counterRequiresTerrain: getUnitCapability(unit, "core/terrain-bound-counterattack") !== undefined
    });
  }
  return profiles;
}

/** Identify supply tails that survive only while a single tile is occupied. */
function getSupplyCuts(pieces: ReadonlyMap<CellId, Piece>): ReadonlyMap<CellId, number> {
  const discovered = new Map<CellId, number>();
  const cuts = new Map<CellId, number>();
  let time = 0;

  function frame(piece: Piece) {
    const { cell, unit } = piece;
    const entered = ++time;
    discovered.set(cell.cell.id, entered);
    // All generators can be considered linked to a virtual root. A branch
    // with its own generator therefore stays powered if its parent dies.
    return {
      piece,
      entered,
      low: cell.source ? 0 : entered,
      value: (unit.strength === 1 ? 1.5 : 0.7) + piece.income * 2.3,
      disconnected: 0,
      neighborIndex: 0
    };
  }

  for (const piece of pieces.values()) {
    if (!piece.powered || !piece.cell.source || !piece.cell.conductor || discovered.has(piece.cell.cell.id)) continue;
    const stack = [frame(piece)];
    while (stack.length) {
      const current = stack.at(-1)!;
      const parent = stack.at(-2);
      const neighbor = current.piece.cell.neighbors[current.neighborIndex++];
      if (neighbor) {
        if (neighbor === parent?.piece.cell || !neighbor.conductor) continue;
        const other = pieces.get(neighbor.cell.id);
        if (!other?.powered || other.unit.ownerId !== piece.unit.ownerId) continue;
        const visitedAt = discovered.get(neighbor.cell.id);
        if (visitedAt === undefined) stack.push(frame(other));
        else current.low = Math.min(current.low, visitedAt);
      } else {
        stack.pop();
        if (current.disconnected > 0) cuts.set(current.piece.cell.cell.id, current.disconnected);
        if (parent) {
          parent.low = Math.min(parent.low, current.low);
          parent.value += current.value;
          if (current.low >= parent.entered) parent.disconnected += current.value;
        }
      }
    }
  }
  return cuts;
}

function attackCells(
  cells: ReadonlyMap<CellId, CellProfile>, cache: Map<CellProfile, Map<string, readonly CellProfile[]>>,
  cell: CellProfile, unit: UnitProfile
): readonly CellProfile[] {
  if (unit.attackMin === 1 && unit.attackMax === 1) return cell.neighbors;
  const range = `${unit.attackMin}:${unit.attackMax}`;
  const byRange = cache.get(cell) ?? new Map<string, readonly CellProfile[]>();
  const known = byRange.get(range);
  if (known) return known;
  const targets = [];
  for (const candidate of cells.values()) {
    const dq = candidate.q - cell.q;
    const dr = candidate.r - cell.r;
    const distance = Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr));
    if (distance >= unit.attackMin && distance <= unit.attackMax) targets.push(candidate);
  }
  byRange.set(range, targets);
  cache.set(cell, byRange);
  return targets;
}

/** Evaluate both established income and the ability to reach and hold the next front. */
export function createAiEvaluator(root: GameState, terrains: TerrainCatalog, units: UnitCatalog) {
  const cells = describeCells(root, terrains);
  const unitProfiles = describeUnits(units);
  const anchorsMatter = root.settings.matchConditionIds?.includes("core/lose-all-survival-anchors") ?? false;
  const attackRanges = new Map<CellProfile, Map<string, readonly CellProfile[]>>();
  const cached = new WeakMap<GameState, ReadonlyMap<TeamId, TeamPosition>>();
  const players = Object.values(root.players);
  addStrategicRoutes(root, cells);

  function positions(state: GameState): ReadonlyMap<TeamId, TeamPosition> {
    const known = cached.get(state);
    if (known) return known;

    const totals = new Map<TeamId, TeamPosition>(Object.values(state.teams)
      .map(({ id }) => [id, { value: 0, pieces: 0, routes: new Map() }]));
    const powered = getPoweredUnitIds(state, terrains);
    const exhausted = new Set(state.turn.exhaustedUnitIds);
    const pieces = new Map<CellId, Piece>();
    const anchors = new Map<PlayerId, number>();
    const powerOwners = new Set<PlayerId>();
    const actor = state.turn.currentPlayerId;
    const actionPhase = state.turn.phase === "action";
    const economy = 3.4 + 1.8 / (1 + state.turn.round / 12);

    for (const unit of Object.values(state.units)) {
      const cell = cells.get(unit.cellId);
      const profile = unitProfiles.get(unit.definitionId);
      if (!cell || !profile) continue;
      const team = state.players[unit.ownerId]?.teamId;
      const hasPower = powered.has(unit.id);
      const garrison = cell.garrisonRequiresPower && !hasPower ? 0 : cell.garrison;
      const canLeave = cell.movementEnabled && unit.strength > garrison;
      const ready = !hasPower || unit.strength >= profile.poweredThreshold;
      const attackForce = profile.attackMax > 0 && ready && (!profile.attackAdvances || canLeave)
        ? Math.max(0, unit.strength - (profile.attackAdvances && hasPower ? profile.poweredDecay : 0)) : 0;
      const source = cell.income;
      const income = source.amount > 0 && (!source.requiresPower || hasPower)
        && (!source.condition || matchesSpatialPredicate(state, terrains, cell.cell.id, unit.ownerId, source.condition, powered))
        ? source.amount : 0;
      const counterLimit = profile.counterLimit === 0 ? 0
        : cell.counterLimit ?? (profile.counterRequiresTerrain ? 0 : profile.counterLimit);
      pieces.set(unit.cellId, {
        unit, cell, ...(team ? { team } : {}), powered: hasPower, income, counterLimit,
        exhausted: actionPhase && exhausted.has(unit.id), mobile: cell.movementEnabled && profile.move > 0,
        attackForce
      });
      if (!team) continue;
      if (cell.anchor) anchors.set(unit.ownerId, (anchors.get(unit.ownerId) ?? 0) + 1);
      if (hasPower) powerOwners.add(unit.ownerId);
      const score = totals.get(team)!;
      score.pieces++;
      score.value += unit.strength * (profile.move > 0 || profile.attackMax > 0 ? 1 : counterLimit > 0 ? 0.87 : 0.68)
        + (hasPower ? 0.6 : 0.13) + income * economy
        + (cell.source && cell.conductor ? 3.5 : 0)
        + (cell.anchor && anchorsMatter ? 3.5 : 0);
    }

    for (const player of players) {
      const points = state.players[player.id]?.reinforcementPoints ?? 0;
      totals.get(player.teamId)!.value += points * (powerOwners.has(player.id) ? 0.84 : 0.12);
    }

    const attacks = new Map<Piece, Map<PlayerId, AttackWave>>();
    for (const piece of pieces.values()) {
      if (!piece.team) continue;
      const score = totals.get(piece.team)!;
      if (piece.mobile) {
        let expansion = 0;
        for (const neighbor of piece.cell.neighbors) {
          if (!neighbor.occupiable || pieces.has(neighbor.cell.id)) continue;
          if (piece.powered && neighbor.conductor) expansion += 0.28 + (neighbor.income.amount > 0 ? 0.32 : 0);
          else expansion += 0.10;
        }
        score.value += Math.min(1.5, expansion) * (0.42 + Math.min(6, piece.unit.strength) * 0.12);

        for (const route of piece.cell.routes) {
          if (route.distance === 0) continue;
          const target = pieces.get(route.target.cell.id);
          if (target?.team === piece.team || (!target && route.prize === 0)) continue;
          const force = target
            ? Math.min(1.15, (piece.attackForce + 0.5) / (target.unit.strength + 0.4))
            : 0.85 + Math.min(piece.unit.strength, 6) * 0.04;
          const prize = route.prize + (target?.team ? 2.8 : 0);
          const reach = (prize * force) / (1 + route.distance * 0.52);
          const previous = score.routes.get(route.target.cell.id) ?? 0;
          if (reach > previous) score.routes.set(route.target.cell.id, reach);
        }
      }
      if (piece.attackForce === 0 || (piece.exhausted && piece.unit.ownerId === actor)) continue;
      const profile = unitProfiles.get(piece.unit.definitionId)!;
      for (const cell of attackCells(cells, attackRanges, piece.cell, profile)) {
        const target = pieces.get(cell.cell.id);
        if (!target?.team || target.team === piece.team) continue;
        const attackers = attacks.get(target) ?? new Map<PlayerId, AttackWave>();
        const wave = attackers.get(piece.unit.ownerId) ?? { force: 0, largest: 0, smallest: Infinity, count: 0 };
        wave.force += piece.attackForce;
        wave.largest = Math.max(wave.largest, piece.attackForce);
        wave.smallest = Math.min(wave.smallest, piece.attackForce);
        wave.count++;
        attackers.set(piece.unit.ownerId, wave);
        attacks.set(target, attackers);
      }
    }

    const cuts = attacks.size ? getSupplyCuts(pieces) : undefined;
    for (const [target, attackers] of attacks) {
      let exposure = 0;
      for (const [owner, wave] of attackers) {
        const immediate = actionPhase && owner === actor;
        let counterLimit = target.counterLimit;
        if (immediate) {
          counterLimit = target.exhausted ? 0 : counterLimit - (state.turn.counterattacksUsed[target.cell.cell.id] ?? 0);
        }
        const defense = counterLimit > 0;
        const hold = target.unit.strength;
        const totalForce = wave.largest + 0.72 * (wave.force - wave.largest);
        const directBreach = wave.largest >= hold;
        const canBait = wave.count > counterLimit && totalForce >= hold;
        const breach = directBreach || canBait || (!defense && totalForce >= hold);
        const trade = defense ? Math.min(hold, directBreach ? wave.largest : wave.smallest) : 0;
        const stake = 1 + target.income * 1.1 + (target.cell.source ? 1.8 : 0)
          + Math.min(35, cuts?.get(target.cell.cell.id) ?? 0) * 0.48
          + (target.cell.anchor && anchorsMatter && anchors.get(target.unit.ownerId) === 1 ? 8 : 0);
        const danger = breach ? stake * 0.64 + Math.max(0, hold - trade) * 0.38
          : Math.min(0.9, (totalForce / hold) ** 2) * (stake * 0.29 + (defense ? 0 : totalForce * 0.24));
        exposure = Math.max(exposure, danger * (immediate ? 1 : target.unit.ownerId === actor ? 0.63 : 0.76));
      }
      totals.get(target.team!)!.value -= exposure;
    }

    for (const score of totals.values()) {
      for (const value of score.routes.values()) score.value += value * 0.85;
      score.routes.clear();
    }
    cached.set(state, totals);
    return totals;
  }

  return (state: GameState, perspective: TeamId): number => {
    if (state.turn.phase === "finished") {
      const winners = state.result?.winningTeamIds ?? [];
      if (winners.length === 0) return 0;
      const terminal = TERMINAL_POSITION_SCORE - Math.min(100_000, Math.max(0, state.sequence - root.sequence));
      return winners.includes(perspective) ? terminal : -terminal;
    }

    const totals = positions(state);
    const own = totals.get(perspective)?.value ?? 0;
    let strongest = -Infinity;
    let otherTotal = 0;
    let opponents = 0;
    for (const [team, score] of totals) {
      if (team === perspective || score.pieces === 0) continue;
      strongest = Math.max(strongest, score.value);
      otherTotal += score.value;
      opponents++;
    }
    const enemy = opponents ? strongest * 0.7 + otherTotal / opponents * 0.3 : 0;
    return Math.max(-TERMINAL_POSITION_SCORE / 2, Math.min(TERMINAL_POSITION_SCORE / 2, own - enemy));
  };
}
