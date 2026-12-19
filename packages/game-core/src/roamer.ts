import { attackExchange, movingStrength } from "./combat.js";
import { neighbourIds } from "./topology.js";
import type { GameState, CellId, PlayerId, MatchPhase } from "./state.js";
import type { GameIntent } from "./simulation.js";

export class OutsideModel extends Error {}

export interface RoamerBoard {
  /** Signed stacks relative to the root actor. Zero is empty. */
  readonly a: Int32Array;
  readonly p: Uint8Array;
  readonly spent: Uint8Array;
  readonly counter: Uint8Array;
}

type Rules = NonNullable<GameState["settings"]["modRuleSet"]>;
const decay = { amount: 1, minimumStrength: 1 };
const maxStack = 0x7fffffff;
const supported = new Set(["core/plain", "core/stronghold", "core/ocean", "core/mountain", "core/void"]);

/**
 * Trusted default two-seat roamer maps only. This is a projection for
 * simulation, never an input validator or a source of protocol snapshots.
 * Each instance owns its scratch queue. No search budgets or scoring here.
 */
export function createRoamerBoard(state: GameState, standardRules: Rules) {
  const team = state.players[state.turn.currentPlayerId]?.teamId;
  const players = Object.values(state.players);
  const cells = Object.values(state.cells);
  const n = cells.length;
  if (!team || players.length !== 2 || players.every(p => p.teamId === team)
      || state.settings.friendlyFire || !standardRules
      || JSON.stringify(state.settings.modRuleSet) !== JSON.stringify(standardRules)
      || Object.keys(state.settings.terrainCapabilityOverrides ?? {}).length
      || cells.some(c => !supported.has(c.terrainId))) throw new OutsideModel("Unsupported roamer rules");
  const idx = new Map(cells.map((c, i) => [c.id, i]));
  const base = cells.map(c => c.terrainId === "core/stronghold");
  const sea = cells.map(c => c.terrainId === "core/ocean");
  const land = cells.map((c,i) => c.terrainId === "core/plain" || base[i]!);
  for (const [i, c] of cells.entries()) {
    if (c.unitId && state.units[c.unitId]?.cellId !== c.id) throw new OutsideModel("Invalid occupant");
    if (!state.cellTriggers) continue;
    const { enter = [], leave = [] } = state.cellTriggers[c.id] ?? {};
    if (enter.length !== Number(land[i] || sea[i])
        || leave.length !== Number(sea[i])
        || enter.some(e => e.relatedCellId || e.relationId !== "core/exhaust-unpowered-after-capture")
        || leave.some(e => e.relatedCellId || e.relationId !== "core/exhaust-on-departure")) {
      throw new OutsideModel("Unsupported cell trigger");
    }
  }
  const adj = cells.map(c => neighbourIds(c.coordinate, state.board)
    .map(k => idx.get(k)).filter((j): j is number => j !== undefined && (land[j]! || sea[j]!)));
  const hubs = base.flatMap((b,i) => b ? [i] : []);
  const queue = new Int32Array(n);
  const fresh = () => new Uint8Array(n);

  function connect(t: RoamerBoard) {
    let count = 0;
    t.p.fill(0);
    for (const i of hubs) if (t.a[i]) {
      t.p[i] = 1;
      queue[count++] = i;
    }
    for (let h = 0; h < count; h++) {
      const i = queue[h]!;
      for (const j of adj[i]!) {
        if (t.p[j] || !land[j] || t.a[i]! * t.a[j]! <= 0) continue;
        t.p[j] = 1;
        queue[count++] = j;
      }
    }
    return t;
  }

  function load(s: GameState): RoamerBoard {
    const t = { a: new Int32Array(n), p: fresh(), spent: fresh(), counter: fresh() };
    const tired = new Set(s.turn.exhaustedUnitIds);
    for (const u of Object.values(s.units)) {
      const i = idx.get(u.cellId);
      if (i === undefined || s.cells[u.cellId]?.unitId !== u.id || (!land[i] && !sea[i]) || u.definitionId !== "core/roamer"
          || u.markers?.length || !Number.isSafeInteger(u.strength) || u.strength < 1
          || u.strength > maxStack || !s.players[u.ownerId]) throw new OutsideModel("Unsupported stack");
      t.a[i] = s.players[u.ownerId]!.teamId === team ? u.strength : -u.strength;
      t.spent[i] = Number(tired.has(u.id));
    }
    for (const [cell, count] of Object.entries(s.turn.counterattacksUsed)) {
      const i = idx.get(cell as CellId);
      if (i === undefined || !Number.isInteger(count) || count < 0 || count > (base[i] ? 6 : 1))
        throw new OutsideModel("Unsupported counter");
      t.counter[i] = count;
    }
    return connect(t);
  }

  function charge(t: RoamerBoard, i: number, add = 1): RoamerBoard {
    const v = t.a[i]! + add;
    if (!Number.isSafeInteger(v) || Math.abs(v) > maxStack || !t.p[i] || add * t.a[i]! < 0)
      throw new OutsideModel("Invalid reinforcement");
    const a = t.a.slice();
    a[i] = v;
    return { ...t, a };
  }

  const renew = (t: RoamerBoard): RoamerBoard => ({ ...t, spent: fresh(), counter: fresh() });

  // Precondition: the caller chose a legal edge of this board.
  function apply(t: RoamerBoard, i: number, j: number): RoamerBoard {
    const a = t.a.slice(), side = Math.sign(a[i]!), strength = Math.abs(a[i]!);
    const guard = Math.abs(a[j]!), force = strength - t.p[i]!;
    const out = { a, p: fresh(), spent: t.spent.slice(), counter: t.counter.slice() };
    if (guard) {
      const live = !t.spent[j] && t.counter[j]! < (base[j] ? 6 : 1);
      if (live) out.counter[j] = t.counter[j]! + 1;
      const hit = attackExchange(force, guard, live);
      if (hit.captured) {
        a[i] = side * t.p[i]!;
        a[j] = side * hit.arrival;
      } else {
        a[j] = -side * hit.remaining;
        if (hit.retaliates) a[i] = 0;
        else out.spent[i] = 1;
      }
    } else {
      a[i] = side * t.p[i]!;
      a[j] = side * movingStrength(strength, !!t.p[i], decay);
    }
    connect(out);
    // Only old, same-side survivors can lose power. All penalties use
    // the pre-penalty closure. Removing unlit cells cannot cut a lit path.
    if (guard) for (let k = 0; k < n; k++) {
      if (t.p[k] && !out.p[k] && a[k]! * t.a[k]! > 0) {
        a[k] = a[k]! - Math.sign(a[k]!);
        if (!a[k]) out.spent[k] = 0;
      }
    }
    if (a[j]! * side > 0) {
      out.spent[j] = Number(strength <= 1 || (sea[i] && !sea[j]) || (guard > 0 && !out.p[j])
        || adj[j]!.some(k => base[k] && a[k]! * side < 0));
    }
    if (!a[i]) out.spent[i] = 0;
    if (!a[j]) out.spent[j] = 0;
    return out;
  }

  function actions(t: RoamerBoard, side: number, firstOnly = false) {
    const moves: { i: number; j: number; code: number }[] = [];
    for (let i = 0; i < n; i++) {
      if (t.a[i]! * side <= t.p[i]! || t.spent[i]) continue;
      for (const j of adj[i]!) if (t.a[j]! * side <= 0) {
        moves.push({ i, j, code: i * n + j });
        if (firstOnly) return moves;
      }
    }
    return moves;
  }
  return { root: load(state), idx, n, base, sea, land, adj, hubs, charge, renew, apply, actions };
}

export interface RoamerPosition {
  readonly t: RoamerBoard;
  readonly side: number;
  readonly round: number;
  readonly phase: MatchPhase;
  readonly winner: number;
  readonly funds: Record<number, number>;
}
type Edge =
  | { type: "end-action-phase" | "end-reinforcement-phase"; i?: never; j?: never }
  | { type: "reinforce-unit"; i: number; j?: never }
  | { type: "move-unit" | "attack-unit"; i: number; j: number };

/** Full control state for bounded simulations with default anchor victory.
 * Use legal(position) to obtain the edges for step(position, edge). */
export function createRoamerSimulation(state: GameState, standardRules: Rules) {
  const conditions = state.settings.matchConditionIds;
  if (conditions?.length !== 2 || conditions[0] !== "core/lose-all-survival-anchors"
      || conditions[1] !== "core/last-team-standing" || state.result
      || !["action", "reinforcement"].includes(state.turn.phase)
      || !Number.isSafeInteger(state.turn.round) || state.turn.round < 1
      || Object.values(state.players).some(p => !Number.isSafeInteger(p.reinforcementPoints) || p.reinforcementPoints < 0)) {
    throw new OutsideModel("Unsupported turn");
  }
  const sim = createRoamerBoard(state, standardRules);
  const cells = [...sim.idx.keys()];
  const rootId = state.turn.currentPlayerId;
  const sign = (id: PlayerId) => id === rootId ? 1 : -1;
  const players = Object.values(state.players);
  const seats = Object.fromEntries(players.map(p => [sign(p.id), p.seat]));
  const root: RoamerPosition = {
    t: sim.root, side: 1, round: state.turn.round, phase: state.turn.phase, winner: 0,
    funds: Object.fromEntries(players.map(p => [sign(p.id), p.reinforcementPoints]))
  };
  const indices = cells.map((_, i) => i);
  const owns = (t: RoamerBoard, side: number) => indices.some(i => sim.base[i] && side * t.a[i]! > 0);
  const income = (t: RoamerBoard, side: number) => indices.filter(i => t.p[i] && t.a[i]! * side > 0).length;
  if (!owns(root.t, 1) || !owns(root.t, -1)) throw new OutsideModel("Missing anchor");
  const key = (s: GameState, m: GameIntent) => {
    if (!("unitId" in m)) return m.type;
    return [m.type, s.units[m.unitId]!.cellId, m.type === "move-unit" ? m.destinationId : m.type === "attack-unit" ? m.targetId : ""].join("|");
  };
  function legal({ t, phase, funds, side }: RoamerPosition) {
    const out = new Map<string, Edge>();
    if (phase === "action") {
      out.set("end-action-phase", { type: "end-action-phase" });
      for (const { i, j } of sim.actions(t, side)) {
        const type = t.a[j] ? "attack-unit" : "move-unit";
        out.set([type, cells[i], cells[j]].join("|"), { type, i, j });
      }
    } else if (phase === "reinforcement") {
      out.set("end-reinforcement-phase", { type: "end-reinforcement-phase" });
      if (funds[side]! > 0) for (const i of indices) {
        if (t.a[i]! * side > 0 && t.p[i]) out.set("reinforce-unit|" + cells[i] + "|", { type: "reinforce-unit", i });
      }
    }
    return out;
  }
  const stop = (x: RoamerPosition): RoamerPosition => ({ ...x, phase: "reinforcement", t: { ...x.t, spent: new Uint8Array(sim.n) } });
  const auto = (x: RoamerPosition) => sim.actions(x.t, x.side, true).length ? x : stop(x);
  function step(x: RoamerPosition, { type, i, j }: Edge): RoamerPosition {
    const { side, t } = x;
    if (x.phase === "action") {
      if (type === "end-action-phase" && i === undefined && j === undefined) return stop(x);
      if (i === undefined || j === undefined || type !== (t.a[j] ? "attack-unit" : "move-unit")
          || !sim.adj[i]?.includes(j) || t.a[i]! * side <= t.p[i]!
          || t.spent[i] || t.a[j]! * side > 0) throw new OutsideModel("Illegal action");
      const next = sim.apply(t, i, j);
      for (const loser of [side, -side]) {
        if (owns(next, loser)) continue;
        const funds = { ...x.funds };
        for (const k of indices) if (next.a[k]! * loser > 0) {
          next.a[k] = next.p[k] = next.spent[k] = 0;
          funds[loser] = 0;
        }
        return { ...x, t: next, funds, winner: -loser, phase: "finished" };
      }
      return auto({ ...x, t: next });
    }
    const funds = { ...x.funds };
    if (x.phase !== "reinforcement") throw new OutsideModel("Terminal state");
    if (j !== undefined || (i === undefined ? type !== "end-reinforcement-phase"
        : type !== "reinforce-unit" || !funds[side] || !(t.a[i]! * side > 0)))
      throw new OutsideModel("Illegal reinforcement");
    const next = i === undefined ? t : sim.charge(t, i, side);
    if (i !== undefined) {
      funds[side] = funds[side]! - 1;
      if (funds[side]) return { ...x, t: next, funds };
    }
    funds[-side] = funds[-side]! + income(next, -side);
    if (!Number.isSafeInteger(funds[-side]) || x.round >= Number.MAX_SAFE_INTEGER) {
      throw new OutsideModel("Turn overflow");
    }
    return auto({ ...x, t: sim.renew(next), funds, side: -side, phase: "action",
      round: x.round + Number(seats[-side]! <= seats[side]!) });
  }
  return { root, legal, key, step, cells, sign, income, adj: sim.adj, base: sim.base,
    land: sim.land, sea: sim.sea };
}
