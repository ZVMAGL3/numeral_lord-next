import { getPoweredUnitIds, type GameState, type PlayerId } from "../../packages/game-core/src/index.js";
import { Allocations, assignments } from "./kernel-allocations.js";
import { Interrupted, PositionSpace, Work, type Choice, type Limits } from "./kernel-position.js";

interface Decision {
  forced: boolean;
  choice?: Choice;
}

export interface Query extends Limits {
  /** Number of player changes allowed before the last attack phase. */
  handoffs: number;
  attacker?: PlayerId;
}

export class TacticalSolver {
  private table = new Map<string,Decision>();
  constructor(readonly space = new PositionSpace(), readonly capacity = 4096) {
    if (!Number.isSafeInteger(capacity) || capacity < 0) throw new RangeError("Invalid cache capacity");
  }
  clear() { this.table.clear(); }

  solve(root: GameState, query: Query) {
    const work = new Work(query);
    const attacker = query.attacker ?? root.turn.currentPlayerId;
    const stats = { expanded: 0, hits: 0, allocations: 0, covered: 0n, unreachable: 0, reordered: 0 };
    const finish = (status: "forced" | "refuted" | "unknown" | "unsupported", decision?: Decision) => ({
      status, ...stats, covered: stats.covered.toString(), operations: work.operations, cached: this.table.size,
      commands: decision?.choice ? [...this.space.commands(root,decision.choice)] : []
    });
    if (!Number.isSafeInteger(query.handoffs) || query.handoffs < 0) throw new RangeError("Invalid horizon");
    if (!this.space.accepts(root) || !root.players[attacker]) return finish("unsupported");
    const { space, table, capacity } = this;
    const visit = (s: GameState, left: number, depth: number, sleep?: ReadonlySet<string>): boolean => {
      work.tick();
      if (s.turn.phase === "finished") return space.env.terminalValue(s,s.players[attacker]!.teamId)! > 0;
      if (left < 0 || (!left && s.turn.phase === "reinforcement")) return false;
      if (depth >= 256) throw new Interrupted();
      const key = JSON.stringify([attacker,left,space.key(s)]);
      const hit = table.get(key);
      if (hit) { stats.hits++; return hit.forced; }
      stats.expanded++;
      const save = (d: Decision) => {
        if (capacity) {
          if (table.size >= capacity) table.delete(table.keys().next().value!);
          table.set(key,d);
        }
        if (!depth) rootDecision = d;
        return d.forced;
      };
      const own = s.turn.currentPlayerId === attacker;
      if (!left && own) {
        // Entering a hostile anchor's ring exhausts the arriving unit. Only
        // current neighbours can hit it this turn. Count even tired units and
        // ignore garrisons, so this remains an upper bound after any power cut.
        for (const k of space.forts) {
          const id = s.cells[k]!.unitId;
          if (!id || s.units[id]!.ownerId === attacker) continue;
          let force = 0;
          for (const j of space.neighbours.get(k)!) {
            const uid = s.cells[j]!.unitId;
            if (uid && s.units[uid]!.ownerId === attacker) force += s.units[uid]!.strength;
          }
          if (force < s.units[id]!.strength) {
            stats.unreachable++;
            return save({forced:false});
          }
        }
      }
      if (s.turn.phase === "action") {
        // Sleep sets are local to this DFS path. A powered move to empty
        // plain leaves the source occupied and cannot depower another stack.
        // Earlier moves still legal here have distinct sources and targets.
        // Every intervening move must satisfy the same condition. An attack,
        // non-plain arrival or phase boundary resets the set.
        const earlier = new Set(sleep);
        let powered: ReturnType<typeof getPoweredUnitIds> | undefined;
        for (const [index,a] of space.actions(s).entries()) {
          let token: string | undefined;
          if (a.type === "move-unit" && s.cells[a.destinationId]!.terrainId === "core/plain") {
            powered ??= getPoweredUnitIds(s,space.env.ruleSnapshot.terrains);
            if (powered.has(a.unitId)) token = JSON.stringify([a.unitId,a.destinationId]);
          }
          if (token && sleep?.has(token)) { stats.reordered++; continue; }
          work.tick();
          const next = space.env.step(s,a);
          if (visit(next,left,depth+1,token ? earlier : undefined) === own) {
            return save({forced:own,choice:{type:"action",index}});
          }
          // Only a completed sibling with the non-cutoff value can justify
          // suppressing its reverse order, including when its cache entry expires.
          if (token) earlier.add(token);
        }
      } else {
        for (const choice of allocations(space,s,own,work,stats)) {
          const next = space.play(s,choice,work);
          if (visit(next,left-1,depth+1) === own) return save({forced:own,choice});
        }
      }
      // All replies have been checked, including pass and any symbolic covers.
      return save({forced:!own});
    };
    let rootDecision: Decision | undefined;
    try {
      const forced = visit(root,query.handoffs,0);
      rootDecision ??= table.get(JSON.stringify([attacker,query.handoffs,space.key(root)]));
      return finish(forced ? "forced" : "refuted",rootDecision);
    } catch (e) {
      if (!(e instanceof Interrupted)) throw e;
      return finish("unknown");
    }
  }
}

function* allocations(space: PositionSpace, s: GameState, own: boolean, work: Work,
  stats: { allocations: number; covered: bigint }): Generator<Choice> {
  const p = s.turn.currentPlayerId, budget = s.players[p]!.reinforcementPoints;
  const ids = space.slots(s);
  const family = new Allocations(ids.length,budget,work);
  const forts = Object.values(s.units).filter(u => u.ownerId === p && space.forts.includes(u.cellId));
  const attackers = Object.values(s.units).filter(u => u.ownerId !== p);
  const edges = forts.map(f => attackers.flatMap((a,i) =>
    space.neighbours.get(f.cellId)!.includes(a.cellId) ? [i] : []));
  if (forts.length && edges.every(row => row.length) && forts.every(f => ids.includes(f.id))) {
    const total = family.count();
    if (forts.length === 1) {
      // Against the last anchor, replay the strongest defense. Until the killing
      // blow all failed hits have identical attacker-side effects for any weaker
      // guard. Reinforcing other units cannot change occupancy or connectivity.
      const target = forts[0]!;
      const points = ids.map(id => id === target.id ? budget : 0);
      let next = space.play(s,{type:"allocate",points},work);
      while (next.turn.phase === "action" && next.turn.currentPlayerId !== p) {
        const hit = space.env.legal(next).find(a => a.type === "attack-unit" && a.targetId === target.cellId);
        if (!hit) break;
        work.tick();
        next = space.env.step(next,hit);
      }
      if (next.turn.phase === "finished" && space.env.terminalValue(next,s.players[p]!.teamId)! < 0) {
        stats.covered += total;
        return;
      }
      // If the strongest defense survived, exclude only the thresholds beaten
      // by this concrete attack sequence. A counterattack that killed the
      // attacker's last anchor is deliberately not used as a certificate.
      const guard = next.units[target.id];
      if (guard && next.turn.phase !== "finished" && guard.strength <= budget) {
        family.exclude(ids.map(id => id === target.id ? budget - guard.strength : budget));
        stats.covered += total-family.count();
      }
    } else {
      // A distinct one-shot attacker for each fort. Reserve a garrison even for
      // roamers, since capturing another fort may power them. Successful hits
      // never remove a powered source. This is sufficient, not necessary.
      const direct = edges.map((row,j) => row.filter(i => attackers[i]!.strength > forts[j]!.strength));
      for (const match of assignments(direct,work)) {
        const bound = ids.map(() => budget);
        for (const [j,i] of match.entries()) {
          const t = forts[j]!;
          bound[ids.indexOf(t.id)] = attackers[i]!.strength - 1 - t.strength;
        }
        family.exclude(bound);
        if (!family.count()) {
          stats.covered += total;
          return;
        }
      }
      stats.covered += total-family.count();
    }
  }
  const preferred = new Set<number>();
  let split: number[] | undefined;
  if (own) {
    // Order only. No claim of dominance between offensive and defensive points.
    // Empty forts can become survival anchors during the opponent's action.
    const lanes = new Map<number,number>();
    for (const k of space.forts) {
      const id = s.cells[k]!.unitId, guard = id && s.units[id];
      if (guard && guard.ownerId === p) continue;
      const near = space.neighbours.get(k)!;
      const best = ids.map((u,i) => ({u:s.units[u]!,i})).filter(x => near.includes(x.u.cellId))
        .sort((a,b) => b.u.strength - a.u.strength)[0];
      if (best) lanes.set(best.i, Math.min(lanes.get(best.i) ?? Infinity,
        best.u.strength - 1 - (guard?.strength ?? 1)));
    }
    if (lanes.size > 1 && budget) {
      split = ids.map(() => 0);
      for (let i = 0; i < budget; i++) {
        work.tick();
        let slot = -1, gap = Infinity;
        for (const [j,g] of lanes) if (g + split[j]! < gap) {
          slot = j;
          gap = g + split[j]!;
        }
        split[slot] = split[slot]! + 1;
      }
      if (!family.contains(split)) split = undefined;
    }
    if (split) {
      if (split.includes(budget)) preferred.add(split.indexOf(budget));
      stats.allocations++;
      yield {type:"allocate",points:split};
    }
    for (const slot of lanes.keys()) {
      if (slot < 0 || preferred.has(slot) || !budget) continue;
      if (!family.contains(ids.map((_,j) => j === slot ? budget : 0))) continue;
      preferred.add(slot);
      stats.allocations++;
      yield {type:"allocate",points:ids.map((_,j) => j === slot ? budget : 0)};
    }
  }
  for (const points of family.vectors()) {
    if (split && points.every((x,i) => x === split![i])) continue;
    if (budget && preferred.has(points.indexOf(budget))) continue;
    stats.allocations++;
    yield {type:"allocate",points};
  }
}
