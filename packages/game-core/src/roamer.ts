import { executeTransition, type CommandAdapter, nextRound, purchasePoint } from "./turn-rules.js";
import { createSupplyNetwork } from "./roamer-supply.js";
import { createCursor } from "./roamer-cursor.js";
import { resolveTransfer } from "./combat.js";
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

type Touch = (k: number) => void;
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
  const board = boardKernel(state, standardRules);
  const packed = new WeakMap<RoamerBoard, Uint8Array>();
  function allocate(): RoamerBoard {
    const n = board.n, buffer = new ArrayBuffer(n * 7);
    const t = { a: new Int32Array(buffer, 0, n), p: new Uint8Array(buffer, 4 * n, n),
      spent: new Uint8Array(buffer, 5 * n, n), counter: new Uint8Array(buffer, 6 * n, n) };
    packed.set(t, new Uint8Array(buffer));
    return t;
  }
  // A caller may supply an exclusively owned destination. Never modify
  // the parent or expose the kernel's mutable cursor through this API.
  function applyInto(t: RoamerBoard, i: number, j: number, out: RoamerBoard) {
    if (out.a === t.a || out.p === t.p || out.spent === t.spent || out.counter === t.counter)
      throw new RangeError("Transition destination aliases its parent");
    const source = packed.get(t), dest = packed.get(out);
    if (source && dest) {
      dest.set(source);
    } else {
      out.a.set(t.a);
      out.p.set(t.p);
      out.spent.set(t.spent);
      out.counter.set(t.counter);
    }
    return board.apply(out, i, j, undefined, true);
  }
  return {
    ...board, applyInto, allocate,
    apply: (t: RoamerBoard, i: number, j: number) => board.apply(t, i, j),
    charge: (t: RoamerBoard, i: number, add = 1) => board.charge(t, i, add)
  };
}

function boardKernel(state: GameState, standardRules: Rules) {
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
  const fresh = () => new Uint8Array(n);
  const { connect, update } = createSupplyNetwork(adj, land, base, hubs);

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

  function charge(t: RoamerBoard, i: number, add = 1, touch?: Touch): RoamerBoard {
    const v = t.a[i]! + add;
    if (!Number.isSafeInteger(v) || Math.abs(v) > maxStack || !t.p[i] || add * t.a[i]! < 0)
      throw new OutsideModel("Invalid reinforcement");
    touch?.(i);
    const a = touch ? t.a : t.a.slice();
    a[i] = v;
    return touch ? t : { ...t, a };
  }

  const renew = (t: RoamerBoard): RoamerBoard => ({ ...t, spent: fresh(), counter: fresh() });

  // Precondition: the caller chose a legal edge of this board.
  function apply(t: RoamerBoard, i: number, j: number, touch?: Touch, inPlace = !!touch): RoamerBoard {
    touch?.(i);
    touch?.(j);
    const a = inPlace ? t.a : t.a.slice(), side = Math.sign(a[i]!), strength = Math.abs(a[i]!);
    const guard = Math.abs(a[j]!);
    const out = inPlace ? t : { a, p: t.p.slice(), spent: t.spent.slice(), counter: t.counter.slice() };
    const live = guard > 0 && !t.spent[j] && t.counter[j]! < (base[j] ? 6 : 1);
    if (live) out.counter[j] = t.counter[j]! + 1;
    const result = resolveTransfer(strength, !!t.p[i], decay, guard, true, live);
    a[i] = side * result.source;
    a[j] = side * (result.arrival - result.remaining);
    if (result.remaining && !result.retaliates) out.spent[i] = 1;
    update(out, i, j, side, touch);
    if (a[j]! * side > 0) {
      out.spent[j] = Number(strength <= 1 || (sea[i] && !sea[j]) || (guard > 0 && !out.p[j])
        || adj[j]!.some(k => base[k] && a[k]! * side < 0));
    }
    if (!a[i]) out.spent[i] = 0;
    if (!a[j]) out.spent[j] = 0;
    return out;
  }

  const indices = Array.from({ length: n }, (_, i) => i);
  function actions(t: RoamerBoard, side: number, firstOnly = false, sources: readonly number[] = indices) {
    const moves: { i: number; j: number; code: number }[] = [];
    for (const i of sources) {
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
export type RoamerEdge =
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
  const sim = boardKernel(state, standardRules);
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
  const owns = (t: RoamerBoard, side: number) => sim.hubs.some(i => side * t.a[i]! > 0);
  const income = (t: RoamerBoard, side: number) => indices.filter(i => t.p[i] && t.a[i]! * side > 0).length;
  if (!owns(root.t, 1) || !owns(root.t, -1)) throw new OutsideModel("Missing anchor");
  const key = (s: GameState, m: GameIntent) => {
    if (!("unitId" in m)) return m.type;
    return [m.type, s.units[m.unitId]!.cellId, m.type === "move-unit" ? m.destinationId : m.type === "attack-unit" ? m.targetId : ""].join("|");
  };
  function legal({ t, phase, funds, side }: RoamerPosition, actionSources?: readonly number[]) {
    const out = new Map<string, RoamerEdge>();
    if (phase === "action") {
      out.set("end-action-phase", { type: "end-action-phase" });
      for (const { i, j } of sim.actions(t, side, false, actionSources)) {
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
  function reset(t: RoamerBoard, counters: boolean, touch?: Touch): RoamerBoard {
    if (!touch) return counters ? sim.renew(t) : { ...t, spent: new Uint8Array(sim.n) };
    for (const k of indices) {
      if (!t.spent[k] && !(counters && t.counter[k])) continue;
      touch(k);
      t.spent[k] = 0;
      if (counters) t.counter[k] = 0;
    }
    return t;
  }
  const stop = (x: RoamerPosition, touch?: Touch): RoamerPosition =>
    ({ ...x, phase: "reinforcement", t: reset(x.t, false, touch) });
  const auto = (x: RoamerPosition, touch?: Touch) =>
    sim.actions(x.t, x.side, true).length ? x : stop(x, touch);
  type Context = { x: RoamerPosition; touch: Touch | undefined };
  function handoff(x: RoamerPosition, touch?: Touch): RoamerPosition {
    const { side, t } = x;
    const funds = { ...x.funds };
    funds[-side] = funds[-side]! + income(t, -side);
    if (!Number.isSafeInteger(funds[-side]) || x.round >= Number.MAX_SAFE_INTEGER)
      throw new OutsideModel("Turn overflow");
    return { ...x, t: reset(t, true, touch), funds, side: -side, phase: "action",
      round: nextRound(x.round, seats[side]!, seats[-side]!) };
  }

  const compact: CommandAdapter<Context, RoamerEdge, RoamerPosition> = {
    invalid() { throw new OutsideModel("Wrong phase"); },
    stop({ x, touch }, edge) {
      if (edge.i !== undefined || edge.j !== undefined) throw new OutsideModel("Illegal stop");
      return stop(x, touch);
    },
    action({ x, touch }, { type, i, j }) {
      const { t, side } = x;
      if (i === undefined || j === undefined || type !== (t.a[j] ? "attack-unit" : "move-unit")
          || !sim.adj[i]?.includes(j) || t.a[i]! * side <= t.p[i]!
          || t.spent[i] || t.a[j]! * side > 0) throw new OutsideModel("Illegal action");
      return { ...x, t: sim.apply(t, i, j, touch) };
    },
    purchase({ x, touch }, { i, j }, changeSeat) {
      const { t, side } = x;
      if (j !== undefined || i === undefined || !x.funds[side] || !(t.a[i]! * side > 0))
        throw new OutsideModel("Illegal reinforcement");
      const strength = side * t.a[i]!;
      const purchase = purchasePoint(strength, x.funds[side]!);
      const next = sim.charge(t, i, side * (purchase.strength - strength), touch);
      const bought = { ...x, t: next, funds: { ...x.funds, [side]: purchase.points } };
      return changeSeat ? handoff(bought, touch) : bought;
    },
    handoff({ x, touch }, edge) {
      if (edge.i !== undefined || edge.j !== undefined) throw new OutsideModel("Illegal handoff");
      return handoff(x, touch);
    },
    settle({ touch }, edge, result) {
      if (result.phase !== "action") return result;
      const { side, t } = result;
      if (edge.type === "attack-unit") for (const loser of [side, -side]) {
        if (owns(t, loser)) continue;
        const funds = { ...result.funds };
        for (const k of indices) if (t.a[k]! * loser > 0) {
          touch?.(k);
          t.a[k] = t.p[k] = t.spent[k] = 0;
          funds[loser] = 0;
        }
        return { ...result, funds, winner: -loser, phase: "finished" };
      }
      return auto(result, touch);
    }
  };
  function advance(x: RoamerPosition, edge: RoamerEdge, touch?: Touch) {
    return executeTransition(compact, { x, touch }, edge, x.phase, x.funds[x.side]!);
  }
  const step = (x: RoamerPosition, edge: RoamerEdge) => advance(x, edge);
  const cursor = (start = root) => createCursor(start, advance);
  return { root, legal, key, step, cursor, cells, sign, income, adj: sim.adj, base: sim.base,
    land: sim.land, sea: sim.sea };
}
