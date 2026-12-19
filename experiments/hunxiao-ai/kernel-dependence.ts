import { getPoweredUnitIds, type CellId, type GameIntent, type GameState } from "../../packages/game-core/src/index.js";
import type { PositionSpace, Work } from "./kernel-position.js";

type Local = Extract<GameIntent, {type:"move-unit"|"attack-unit"}>;
export function token(a: GameIntent) {
  return a.type === "move-unit" || a.type === "attack-unit"
    ? JSON.stringify([a.unitId,a.type === "move-unit" ? a.destinationId : a.targetId]) : undefined;
}

// This object lives for one position only. An inherited sleeping action must
// be tested again against each intervening move on the NEW network.
export class Dependence {
  private components = new Map<CellId,bigint>();
  private masks = new Map<Local,bigint>();
  private readonly powered;
  private readonly bits: Map<CellId,bigint>;
  constructor(private space: PositionSpace, private state: GameState, private work: Work) {
    this.powered = getPoweredUnitIds(state,space.env.ruleSnapshot.terrains);
    this.bits = space.bits;
  }

  private conductor(k: CellId) {
    const t = this.state.cells[k]!.terrainId;
    return t === "core/plain" || t === "core/stronghold";
  }

  // Colour-blind connectivity deliberately overestimates the effect of a
  // capture. A newly occupied square may join any of its adjacent components.
  private component(k: CellId): bigint {
    const cached = this.components.get(k);
    if (cached !== undefined) return cached;
    const seen = new Set([k]);
    let mask = 0n;
    for (const j of seen) {
      this.work.tick();
      mask |= this.bits.get(j)!;
      for (const h of this.space.neighbours.get(j)!) {
        if (this.conductor(h) && this.state.cells[h]!.unitId) seen.add(h);
      }
    }
    for (const j of seen) this.components.set(j,mask);
    return mask;
  }

  private mask(a: Local) {
    const cached = this.masks.get(a);
    if (cached !== undefined) return cached;
    const from = this.state.units[a.unitId]!.cellId;
    const to = a.type === "move-unit" ? a.destinationId : a.targetId;
    let mask = this.bits.get(from)! | this.bits.get(to)!;
    if (this.conductor(from)) mask |= this.component(from);
    if (this.conductor(to)) {
      if (this.state.cells[to]!.unitId) mask |= this.component(to);
      for (const j of this.space.neighbours.get(to)!) {
        if (!this.conductor(j)) continue;
        // Include empty neighbours too: two simultaneous arrivals can bridge a gap.
        mask |= this.state.cells[j]!.unitId ? this.component(j) : this.bits.get(j)!;
      }
    }
    this.masks.set(a,mask);
    return mask;
  }

  independent(a: GameIntent,b: GameIntent): boolean {
    this.work.tick();
    if (!("unitId" in a) || !("unitId" in b) || a.type === "reinforce-unit" ||
        b.type === "reinforce-unit" || a.unitId === b.unitId) return false;
    const target = (x: Local) => x.type === "move-unit" ? x.destinationId : x.targetId;
    if (target(a) === target(b)) return false;
    for (const x of [a,b]) {
      // Anchor ownership changes may settle the entire game or change interception.
      if (this.space.forts.includes(target(x)) || (x.type === "attack-unit" &&
          this.space.forts.includes(this.state.units[x.unitId]!.cellId))) return false;
    }
    // Moving powered stacks only adds connectivity, and retains both garrisons.
    if (a.type === "move-unit" && b.type === "move-unit" &&
        this.powered.has(a.unitId) && this.powered.has(b.unitId)) return true;
    return (this.mask(a) & this.mask(b)) === 0n;
  }
}
