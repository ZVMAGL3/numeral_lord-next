import {
  getMatchTerrainCapability, getTerrainCapability, getUnitCapability, hasTerrainCapability,
  type TerrainCatalog, type UnitCatalog
} from "@numeral-lord/game-core";
import { getPoweredUnitIds } from "@numeral-lord/game-core";
import { getHexNeighbours, toAxialCoordinate, toCellId } from "@numeral-lord/game-core";
import { matchesSpatialPredicate, type SpatialPredicate } from "@numeral-lord/game-core";
import type { CellId, GameState, MapCell, PlayerId, TeamId, UnitId, UnitState } from "@numeral-lord/game-core";

export const TERMINAL_POSITION_SCORE = 1_000_000;

export interface AiEvaluationWeights {
  readonly economy: number;
  readonly material: number;
  readonly mobility: number;
  readonly attack: number;
  readonly supplyRisk: number;
  readonly approachRisk: number;
  readonly objectives: number;
  readonly reserve: number;
}

export const DEFAULT_AI_EVALUATION_WEIGHTS: AiEvaluationWeights = Object.freeze({
  economy: 1, material: 1, mobility: 1, attack: 1,
  supplyRisk: 1, approachRisk: 1, objectives: 1, reserve: 1
});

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
  customMovement: boolean;
  suppressesNeighbors: boolean;
  entryExhaustion?: Readonly<Record<string, unknown>>;
  departureExhaustion?: Readonly<Record<string, unknown>>;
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
  roamingFloor: number;
  roamingDecay: number;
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
  approachRisk?: { readonly attacker: UnitId; readonly weight: number };
}

interface AttackWave {
  force: number;
  largest: number;
  strikes: AttackStrike[];
}

interface AttackStrike {
  force: number;
  strength: number;
  advances: boolean;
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
    const movement = getTerrainCapability(terrain, "core/terrain-movement")?.config;
    const entryExhaustion = getTerrainCapability(terrain, "core/exhaust-on-entry");
    const departureExhaustion = getTerrainCapability(terrain, "core/exhaust-on-departure");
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
      movementEnabled: movement?.enabled !== false,
      customMovement: movement?.expression !== undefined,
      suppressesNeighbors: hasTerrainCapability(terrain, "core/adjacent-hostile-exhaustion"),
      ...(entryExhaustion ? { entryExhaustion: entryExhaustion.config ?? {} } : {}),
      ...(departureExhaustion ? { departureExhaustion: departureExhaustion.config ?? {} } : {}),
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
    const roamingFloor = positiveInteger(decay?.minimumStrength, 0);
    const roamingDecay = roamingFloor ? positiveInteger(decay?.amount, 0) : 0;
    const attackMin = positiveInteger(attackRange?.min, 0);
    const attackMax = positiveInteger(attackRange?.max, 0);
    profiles.set(unit.id, {
      move: positiveInteger(getUnitCapability(unit, "core/move")?.config?.maxDistance, 0),
      attackMin,
      attackMax: attack && attackMin > 0 && attackMax >= attackMin ? attackMax : 0,
      attackAdvances: attack?.config?.movesIntoTarget !== false,
      poweredThreshold: positiveInteger(getUnitCapability(unit, "core/powered-action-threshold")?.config?.minimumStrength, 1),
      poweredDecay: roamingDecay || 1,
      roamingFloor: roamingDecay ? roamingFloor : 0,
      roamingDecay,
      counterLimit: getUnitCapability(unit, "core/counterattack")
        ? positiveInteger(getUnitCapability(unit, "core/counterattack-limit")?.config?.maxPerActionPhase, 1) : 0,
      counterRequiresTerrain: getUnitCapability(unit, "core/terrain-bound-counterattack") !== undefined
    });
  }
  return profiles;
}

/** Identify supply tails that survive only while a single tile is occupied. */
function getSupplyCuts(pieces: ReadonlyMap<CellId, Piece>, economy: number): ReadonlyMap<CellId, number> {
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
      value: 1.4 + (unit.strength === 1 || cell.income.requiresPower ? piece.income * economy : 0),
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

function breachTrade(wave: AttackWave, hold: number, counters: number): number {
  if (counters <= 0) return 0;

  let direct = Infinity;
  for (const strike of wave.strikes) {
    if (strike.force >= hold) direct = Math.min(direct, strike.advances ? hold : 0);
  }
  if (direct === 0 || wave.strikes.length === 1) return direct;

  function tradeInOrder(strikes: readonly AttackStrike[]): number {
    let remaining = hold;
    let retaliation = counters;
    let spent = 0;
    for (const strike of strikes) {
      if (retaliation <= 0) return spent;
      if (strike.force >= remaining) return spent + (strike.advances ? remaining : 0);
      // A live counter removes a failed attacker but keeps the damage it dealt.
      spent += strike.strength;
      remaining -= strike.force;
      retaliation--;
    }
    return spent;
  }

  const baitFirst = wave.strikes.toSorted((left, right) => left.strength - right.strength || right.force - left.force);
  const strongestFirst = wave.strikes.toSorted((left, right) => right.force - left.force || left.strength - right.strength);
  return Math.min(direct, tradeInOrder(baitFirst), tradeInOrder(strongestFirst));
}

function stopsOnMove(rule: Readonly<Record<string, unknown>> | undefined, from: CellProfile, to: CellProfile): boolean {
  return rule !== undefined
    && (rule.triggerMode !== "terrain-transition" || from.cell.terrainId !== to.cell.terrainId)
    && to.cell.terrainId !== rule.destinationTerrainIdNot;
}

/** Spot nearby garrisons that a mobile stack can cut after one or two setup moves. */
function projectApproachThreats(
  piece: Piece, profile: UnitProfile, pieces: ReadonlyMap<CellId, Piece>, activeActor: PlayerId
): void {
  if (profile.move !== 1 || profile.attackMin !== 1 || profile.attackMax !== 1) return;
  const { team, unit } = piece;
  const owner = unit.ownerId;

  function advance(cell: CellProfile, strength: number, powered: boolean, depth: number): void {
    const garrison = cell.garrisonRequiresPower && !powered ? 0 : cell.garrison;
    if (!cell.movementEnabled || cell.customMovement || strength <= Math.max(profile.roamingFloor, garrison)
      || (powered && strength < profile.poweredThreshold)) return;
    const movingStrength = powered
      ? strength - profile.poweredDecay
      : Math.max(profile.roamingFloor, strength - profile.roamingDecay);
    if (movingStrength < 1) return;

    for (const next of cell.neighbors) {
      if (!next.occupiable || pieces.has(next.cell.id)
        || stopsOnMove(cell.departureExhaustion, cell, next) || stopsOnMove(next.entryExhaustion, cell, next)) continue;
      let nextPowered = next.conductor && (next.source || (cell.conductor && powered));
      let suppressed = false;
      for (const neighbor of next.neighbors) {
        const nearby = pieces.get(neighbor.cell.id);
        if (!nearby) continue;
        if (neighbor.suppressesNeighbors && nearby.team && nearby.team !== team) {
          suppressed = true;
          break;
        }
        if (next.conductor && neighbor.conductor && nearby.powered && nearby.unit.ownerId === owner) nextPowered = true;
      }
      if (suppressed || (nextPowered && movingStrength < profile.poweredThreshold)) continue;

      const forward = movingStrength - (nextPowered && profile.attackAdvances ? profile.poweredDecay : 0);
      const nextGarrison = next.garrisonRequiresPower && !nextPowered ? 0 : next.garrison;
      if (!profile.attackAdvances || (next.movementEnabled && movingStrength > nextGarrison)) {
        for (const targetCell of next.neighbors) {
          const target = pieces.get(targetCell.cell.id);
          if (!target?.team || target.team === team || forward < target.unit.strength) continue;
          const timing = activeActor === owner ? 1 : activeActor === target.unit.ownerId ? 0.76 : 0.86;
          const trade = 1 - 0.25 * (target.unit.strength - 1) / forward;
          const weight = timing * trade * (depth === 1 ? 0.53 : 0.34);
          if (weight > (target.approachRisk?.weight ?? 0)) {
            target.approachRisk = { attacker: unit.id, weight };
          }
        }
      }
      if (depth === 1) advance(next, movingStrength, nextPowered, 2);
    }
  }

  advance(piece.cell, unit.strength, piece.powered, 1);
}

/** Evaluate both established income and the ability to reach and hold the next front. */
export function createAiEvaluator(
  root: GameState, terrains: TerrainCatalog, units: UnitCatalog,
  overrides?: Partial<AiEvaluationWeights>
) {
  const weights = { ...DEFAULT_AI_EVALUATION_WEIGHTS, ...overrides };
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
    const economy = (3.4 + 1.8 / (1 + state.turn.round / 12)) * weights.economy;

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
      score.value += unit.strength * (profile.move > 0 || profile.attackMax > 0 ? 1 : counterLimit > 0 ? 0.87 : 0.68) * weights.material
        + (hasPower ? 0.6 : 0.13) + income * economy
        + (cell.source && cell.conductor ? 3.5 : 0) * weights.objectives
        + (cell.anchor && anchorsMatter ? 3.5 : 0) * weights.objectives;
    }

    for (const player of players) {
      const points = state.players[player.id]?.reinforcementPoints ?? 0;
      totals.get(player.teamId)!.value += points * (powerOwners.has(player.id) ? 0.84 : 0.12) * weights.reserve;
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
        score.value += Math.min(1.5, expansion) * (0.42 + Math.min(6, piece.unit.strength) * 0.12) * weights.mobility;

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
      if (piece.mobile) projectApproachThreats(piece, profile, pieces, actor);
      for (const cell of attackCells(cells, attackRanges, piece.cell, profile)) {
        const target = pieces.get(cell.cell.id);
        if (!target?.team || target.team === piece.team) continue;
        const attackers = attacks.get(target) ?? new Map<PlayerId, AttackWave>();
        const wave = attackers.get(piece.unit.ownerId) ?? { force: 0, largest: 0, strikes: [] };
        wave.force += piece.attackForce;
        wave.largest = Math.max(wave.largest, piece.attackForce);
        wave.strikes.push({ force: piece.attackForce, strength: piece.unit.strength, advances: profile.attackAdvances });
        attackers.set(piece.unit.ownerId, wave);
        attacks.set(target, attackers);
      }
    }

    const exposed = [...pieces.values()].filter((piece) => piece.approachRisk || attacks.has(piece));
    const cuts = exposed.length ? getSupplyCuts(pieces, economy) : undefined;
    const approachLosses = new Map<UnitId, { team: TeamId; value: number }>();
    for (const target of exposed) {
      const cut = (cuts?.get(target.cell.cell.id) ?? 0) * weights.supplyRisk;
      const lastAnchor = target.cell.anchor && anchorsMatter && anchors.get(target.unit.ownerId) === 1;
      const stake = 1 + target.income * 1.1 + (target.cell.source ? 1.8 : 0)
        + Math.min(35, cut) * 0.48 + (lastAnchor ? 8 : 0);
      let exposure = 0;
      for (const [owner, wave] of attacks.get(target) ?? []) {
        const immediate = actionPhase && owner === actor;
        let counterLimit = target.counterLimit;
        if (immediate) {
          counterLimit = target.exhausted ? 0 : counterLimit - (state.turn.counterattacksUsed[target.cell.cell.id] ?? 0);
        }
        const defense = counterLimit > 0;
        const hold = target.unit.strength;
        const totalForce = wave.largest + 0.72 * (wave.force - wave.largest);
        // Retaliation is applied after damage. Multiple attacks can kill even
        // when the garrison would still have counters available at the end.
        const breach = wave.force >= hold;
        const trade = breach ? breachTrade(wave, hold, counterLimit) : 0;
        const danger = breach ? stake * 0.64 + Math.max(0, hold - trade) * 0.38
          : Math.min(0.9, (totalForce / hold) ** 2) * (stake * 0.29 + (defense ? 0 : totalForce * 0.24));
        exposure = Math.max(exposure, danger * (immediate ? 1 : target.unit.ownerId === actor ? 0.63 : 0.76) * weights.attack);
      }
      totals.get(target.team!)!.value -= exposure;
      if (target.approachRisk) {
        const { attacker, weight } = target.approachRisk;
        const extra = (stake + Math.min(20, cut) * 0.24) * weight * weights.approachRisk - exposure;
        // One stack can threaten different supply tiles along alternative routes.
        // Charge the most damaging approach rather than every destination at once.
        if (extra > (approachLosses.get(attacker)?.value ?? 0)) {
          approachLosses.set(attacker, { team: target.team!, value: extra });
        }
      }
    }
    for (const { team, value } of approachLosses.values()) totals.get(team)!.value -= value;

    for (const score of totals.values()) {
      for (const value of score.routes.values()) score.value += value * 0.85 * weights.mobility;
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
