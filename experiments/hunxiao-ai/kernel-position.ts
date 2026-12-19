import { isDeepStrictEqual } from "node:util";
import { getHexNeighbours, toCellId, type CellId, type GameIntent, type GameState } from "../../packages/game-core/src/index.js";
import { createEnvironment, DEFAULT_MATCH_CONDITION_IDS, type Environment } from "./environment.js";

export type Choice = { type: "allocate"; points: readonly number[] } | { type: "action"; index: number };

export class Interrupted extends Error {}

export interface Limits {
  operations?: number;
  timeMs?: number;
  signal?: AbortSignal;
}

export class Work {
  operations = 0;
  readonly deadline: number;
  readonly limit: number;
  constructor(private limits: Limits) {
    this.limit = limits.operations ?? 20000;
    this.deadline = performance.now() + (limits.timeMs ?? 1000);
    if (!Number.isSafeInteger(this.limit) || this.limit < 0 || !Number.isFinite(this.deadline)) {
      throw new RangeError("Invalid work limits");
    }
  }
  tick() {
    if (this.operations >= this.limit || this.limits.signal?.aborted || performance.now() >= this.deadline) {
      throw new Interrupted();
    }
    this.operations++;
  }
}

/** Static board and rules belong to the session. Only validated roots may enter its table. */
export class PositionSpace {
  readonly initial: GameState;
  readonly cells: CellId[];
  readonly bits: Map<CellId,bigint>;
  readonly neighbours = new Map<CellId, CellId[]>();
  readonly forts: CellId[];
  readonly players;
  constructor(readonly env: Environment = createEnvironment()) {
    this.initial = env.initialState();
    if (!isDeepStrictEqual(this.initial.settings.matchConditionIds, DEFAULT_MATCH_CONDITION_IDS)) {
      throw new Error("Unsupported match conditions");
    }
    this.players = Object.values(this.initial.players).sort((a,b) => a.seat - b.seat);
    this.cells = Object.values(this.initial.cells).map(c => c.id).sort();
    this.bits = new Map(this.cells.map((k,i) => [k,1n << BigInt(i)]));
    this.forts = this.cells.filter(k => this.initial.cells[k]!.terrainId === "core/stronghold");
    for (const k of this.cells) {
      this.neighbours.set(k, getHexNeighbours(this.initial.cells[k]!.coordinate, this.initial.board).map(toCellId));
    }
  }

  accepts(s: GameState) {
    const r = this.initial;
    return isDeepStrictEqual(s.settings, r.settings) && isDeepStrictEqual(s.board, r.board)
      && isDeepStrictEqual(s.cellTriggers, r.cellTriggers) && isDeepStrictEqual(s.teams, r.teams)
      && Object.keys(s.players).length === 2 && this.players.every(p => {
        const a = s.players[p.id];
        return a?.id === p.id && a.teamId === p.teamId && a.seat === p.seat
          && Number.isSafeInteger(a.reinforcementPoints) && a.reinforcementPoints >= 0;
      }) && !!s.players[s.turn.currentPlayerId] && Object.keys(s.cells).length === this.cells.length
      && (s.turn.phase === "finished" || this.players.every(p => this.forts.some(k => {
        const id = s.cells[k]!.unitId;
        return id && s.units[id]?.ownerId === p.id;
      })))
      && this.cells.every(k => {
        const a = s.cells[k], b = r.cells[k]!;
        return a?.id === k && a.terrainId === b.terrainId && isDeepStrictEqual(a.coordinate,b.coordinate)
          && (a.unitId === undefined || s.units[a.unitId]?.cellId === k);
      }) && Object.entries(s.units).every(([id,u]) => u.id === id && s.cells[u.cellId]?.unitId === id
        && u.definitionId === "core/roamer" && !u.markers?.length && !!s.players[u.ownerId]
        && Number.isSafeInteger(u.strength) && u.strength > 0);
  }

  // Split IDs and sequence counters have no rule semantics in this profile.
  key(s: GameState) {
    const tired = new Set(s.turn.exhaustedUnitIds);
    const row = [s.turn.round, s.players[s.turn.currentPlayerId]!.seat,
      ...this.players.map(p => s.players[p.id]!.reinforcementPoints)];
    for (const k of this.cells) {
      const id = s.cells[k]!.unitId, u = id && s.units[id];
      row.push(u ? (u.ownerId === this.players[0]!.id ? u.strength : -u.strength) : 0,
        id && tired.has(id) ? 1 : 0, s.turn.counterattacksUsed[k] ?? 0);
    }
    return s.turn.phase + "/" + row.join(",") + "/" + JSON.stringify(s.result?.winningTeamIds ?? []);
  }

  // Stable coordinate ordering keeps saved choices valid after transpositions.
  actions(s: GameState) {
    const rank = (a: GameIntent) => {
      if (a.type === "attack-unit") return (this.forts.includes(a.targetId) ? "0" : "1") + a.targetId;
      if (a.type === "move-unit") return "3" + a.destinationId;
      return "2";
    };
    return this.env.legal(s).map(a => ({ a, k: rank(a) + ("unitId" in a ? s.units[a.unitId]!.cellId : "") }))
      .sort((a,b) => a.k < b.k ? -1 : a.k > b.k ? 1 : 0).map(x => x.a);
  }

  slots(s: GameState) {
    return this.actions(s).flatMap(a => a.type === "reinforce-unit" ? [a.unitId] : []);
  }

  *commands(s: GameState, choice: Choice): Generator<GameIntent> {
    if (choice.type === "action") {
      if (s.turn.phase !== "action") throw new Error("Expected action");
      const intent = this.actions(s)[choice.index];
      if (!intent) throw new RangeError("Invalid action");
      yield intent;
      return;
    }
    const slots = this.slots(s);
    let left = s.players[s.turn.currentPlayerId]!.reinforcementPoints;
    if (s.turn.phase !== "reinforcement" || slots.length !== choice.points.length) throw new Error("Invalid allocation");
    for (const n of choice.points) {
      if (!Number.isSafeInteger(n) || n < 0 || (left -= n) < 0) throw new RangeError("Invalid points");
    }
    for (const [i,n] of choice.points.entries()) {
      for (let j = 0; j < n; j++) yield { type: "reinforce-unit", unitId: slots[i]! };
    }
    if (left || !choice.points.some(Boolean)) yield { type: "end-reinforcement-phase" };
  }

  play(s: GameState, choice: Choice, work: Work) {
    // No reinforcement triggers or income changes before the final command in
    // this profile. Fuse the prefix, keeping phase change and settlement native.
    if (choice.type === "allocate") {
      work.tick();
      const commands = this.commands(s,choice);
      const first = commands.next(); // validates the whole vector
      if (first.done) throw new Error("Missing allocation");
      const p = s.players[s.turn.currentPlayerId]!;
      const total = choice.points.reduce((a,b) => a+b,0);
      if (total < 2) {
        s = this.env.step(s,first.value);
        for (const a of commands) s = this.env.step(s,a);
        return s;
      }
      const ids = this.slots(s);
      const last = total === p.reinforcementPoints ? choice.points.findLastIndex(n => n > 0) : -1;
      const spent = total - Number(last >= 0);
      const units = { ...s.units };
      for (const [i,n] of choice.points.entries()) {
        if (!n) continue;
        const u = units[ids[i]!]!;
        units[u.id] = { ...u, strength:u.strength + n - Number(i === last) };
      }
      const players = { ...s.players, [p.id]: { ...p, reinforcementPoints:p.reinforcementPoints-spent } };
      return this.env.step({ ...s, units, players, sequence:s.sequence+spent },last < 0
        ? { type:"end-reinforcement-phase" } : { type:"reinforce-unit", unitId:ids[last]! });
    }
    for (const a of this.commands(s, choice)) {
      work.tick();
      s = this.env.step(s,a);
    }
    return s;
  }
}
