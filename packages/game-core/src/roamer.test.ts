import { expect, it } from "vitest";
import { createMatchFromMapDefinition } from "../../core-content/src/map-code.js";
import { coreTerrainCatalog as terrains, coreTerrainMod } from "../../core-content/src/terrains.js";
import { coreUnitCatalog as units } from "../../core-content/src/units.js";
import { coreMatchConditionCatalog as conditions } from "../../core-content/src/match-conditions.js";
import { TEST_MAP_DEFINITION } from "../../core-content/test-fixtures/maps.js";
import { createRoamerSimulation, OutsideModel, type RoamerPosition } from "./roamer.js";
import { getPoweredUnitIds } from "./engine.js";
import { applyIntent, getLegalIntents } from "./simulation.js";
import type { GameState } from "./state.js";

const rules = { patterns: coreTerrainMod.spatialPatterns ?? [], rules: coreTerrainMod.rules ?? [] };
function initial(strength: number) {
  return createMatchFromMapDefinition({
    ...TEST_MAP_DEFINITION, columns: 4, terrain: "SSMM",
    terrainLegend: { S: "core/stronghold", M: "core/plain" }, requiredTerrainModIds: [],
    soldiers: [[0, 1, strength], [1, 2, 2], [2, 2, 1], [3, 2, 3]]
  });
}

it.each([2, 3, 5])("matches every command through counterattack, elimination and handoff at strength %i", strength => {
  const root = initial(strength);
  const before = structuredClone(root);
  const sim = createRoamerSimulation(root, rules);
  const seen = new Set<string>();
  const cursor = sim.cursor();
  const working = cursor.position.t;
  function check(x: RoamerPosition) {
    expect(cursor.identity()).toBe(sim.cursor(x).identity());
    expect(cursor.position.t).toBe(working);
    expect(cursor.position).toEqual(x);
    const score = x.t.a.reduce((sum, v, i) => sum + v + Math.sign(v) * x.t.p[i]!,
      x.funds[1]! - x.funds[-1]!);
    expect(cursor.economy).toBe(x.winner ? x.winner * Number.MAX_SAFE_INTEGER : score);
  }
  function visit(state: GameState, x: RoamerPosition, depth: number) {
    check(x);
    const powered = getPoweredUnitIds(state, terrains);
    expect(x.phase).toBe(state.turn.phase);
    expect(x.side).toBe(sim.sign(state.turn.currentPlayerId));
    expect(x.round).toBe(state.turn.round);
    for (const player of Object.values(state.players)) {
      expect(x.funds[sim.sign(player.id)]).toBe(player.reinforcementPoints);
      if (state.result) expect(x.winner === sim.sign(player.id)).toBe(state.result.winningTeamIds.includes(player.teamId));
    }
    for (const [i, id] of sim.cells.entries()) {
      const uid = state.cells[id]!.unitId;
      const u = uid && state.units[uid];
      expect(x.t.a[i]).toBe(u ? u.strength * sim.sign(u.ownerId) : 0);
      expect(x.t.p[i]).toBe(Number(!!uid && powered.has(uid)));
      expect(x.t.counter[i]).toBe(state.turn.counterattacksUsed[id] ?? 0);
      expect(x.t.spent[i]).toBe(Number(!!uid && state.turn.exhaustedUnitIds.includes(uid)));
    }
    const edges = sim.legal(x);
    const intents = getLegalIntents(state, terrains, units);
    expect([...edges.keys()].sort()).toEqual(intents.map(m => sim.key(state, m)).sort());
    if (!depth) return;
    for (const m of intents) {
      const result = applyIntent(state, m, "test-" + depth, terrains, units, conditions);
      if (!result.accepted) throw new Error(result.error.code);
      for (const e of result.events) seen.add(e.type);
      const edge = edges.get(sim.key(state, m))!;
      cursor.push(edge);
      visit(result.state, sim.step(x, edge), depth - 1);
      cursor.pop();
      check(x);
    }
  }
  visit(root, sim.root, 4);
  expect(seen.has("turn-started")).toBe(true);
  expect(seen.has("unit-counterattacked")).toBe(true);
  expect(seen.has("match-finished")).toBe(true);
  expect(root).toEqual(before);
});

it("rejects incompatible rules, out-of-range stacks and stale phase edges", () => {
  const s = initial(4);
  const sim = createRoamerSimulation(s, rules);
  const stop = sim.legal(sim.root).get("end-action-phase")!;
  expect(() => sim.step(sim.step(sim.root, stop), stop)).toThrow(OutsideModel);
  expect(() => sim.step(sim.root, { type: "move-unit", i: 0, j: 1 })).toThrow(OutsideModel);
  const u = Object.values(s.units)[0]!;
  expect(() => createRoamerSimulation({ ...s, units: { ...s.units, [u.id]: { ...u, strength: 2 ** 31 } } }, rules)).toThrow(OutsideModel);
  expect(() => createRoamerSimulation(s, { patterns: [], rules: [] })).toThrow(OutsideModel);
  const c = Object.values(s.cells)[0]!;
  expect(() => createRoamerSimulation({ ...s, cells: { ...s.cells, [c.id]: { ...c, terrainId: "mod/oil-field" } } }, rules)).toThrow(OutsideModel);
});

it("matches native supply and casualties on branching maps without mutating siblings", () => {
  let seed = 319;
  const draw = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed * n / 2 ** 32);
  };
  let checked = 0, restored = 0, disconnected = 0;
  for (let trial = 0; trial < 100; trial++) {
    let terrain = "S";
    const soldiers: [number, number, number][] = [[0, 1, 4], [19, 2, 3]];
    for (let i = 1; i < 19; i++) {
      const tile = "MMMMMMSOP"[draw(9)]!;
      terrain += tile;
      if (tile !== "P" && draw(5)) soldiers.push([i, 1 + draw(2), 1 + draw(4)]);
    }
    const state = createMatchFromMapDefinition({
      ...TEST_MAP_DEFINITION, columns: 5, terrain: terrain + "S", requiredTerrainModIds: [], soldiers
    });
    const sim = createRoamerSimulation(state, rules);
    const cursor = sim.cursor();
    const before = structuredClone(sim.root.t);
    const legal = sim.legal(sim.root);
    for (const m of getLegalIntents(state, terrains, units)) {
      if (m.type !== "move-unit" && m.type !== "attack-unit") continue;
      const r = applyIntent(state, m, "supply-" + checked, terrains, units, conditions);
      if (!r.accepted) throw new Error(r.error.code);
      const native = r.state;
      const powered = getPoweredUnitIds(native, terrains);
      const edge = legal.get(sim.key(state, m))!;
      const next = sim.step(sim.root, edge);
      cursor.push(edge);
      expect(cursor.identity()).toBe(sim.cursor(next).identity());
      expect(cursor.position).toEqual(next);
      cursor.pop();
      expect(cursor.identity()).toBe(sim.cursor().identity());
      expect(cursor.position).toEqual(sim.root);
      const { t } = next;
      const expected = sim.cells.map(id => {
        const uid = native.cells[id]!.unitId;
        const u = uid && native.units[uid];
        return u ? u.strength * sim.sign(u.ownerId) : 0;
      });
      expect(Array.from(t.a)).toEqual(expected);
      expect(Array.from(t.p)).toEqual(sim.cells.map(id => Number(powered.has(native.cells[id]!.unitId!))));
      for (let k = 0; k < expected.length; k++) if (before.a[k]! * t.a[k]! > 0) {
        if (before.p[k] && !t.p[k]) disconnected++;
        if (!before.p[k] && t.p[k]) restored++;
      }
      checked++;
    }
    expect(sim.root.t).toEqual(before);
  }
  expect(checked).toBeGreaterThan(500);
  expect(restored).toBeGreaterThan(0);
  expect(disconnected).toBeGreaterThan(0);
});

it("rewinds a rejected final purchase after the stack was changed", () => {
  const sim = createRoamerSimulation(initial(4), rules);
  const x = { ...sim.step(sim.root, { type: "end-action-phase" }),
    funds: { 1: 1, [-1]: Number.MAX_SAFE_INTEGER } };
  const cursor = sim.cursor(x);
  expect(() => cursor.push({ type: "reinforce-unit", i: 0 })).toThrow(OutsideModel);
  expect(cursor.position).toEqual(x);
  expect(cursor.depth).toBe(0);
  expect(() => cursor.pop()).toThrow(RangeError);
});

it("distinguishes spent flags, counters on empty cells, reserves and high stack bits", () => {
  const sim = createRoamerSimulation(initial(4), rules);
  const x = sim.root;
  const variants = [x, { ...x, round: 2 }, { ...x, side: -1 },
    { ...x, funds: { ...x.funds, 1: 17 } },
    { ...x, t: { ...x.t, a: Int32Array.of(65540, -2, -1, -3) } },
    { ...x, t: { ...x.t, spent: Uint8Array.of(1, 0, 0, 0) } },
    ...[0, 1].map(n => ({ ...x, t: { ...x.t, a: Int32Array.of(4, -2, -1, 0),
      counter: Uint8Array.of(0, 0, 0, n) } }))];
  expect(new Set(variants.map(v => sim.cursor(v).identity())).size).toBe(variants.length);
});
