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
  function visit(state: GameState, x: RoamerPosition, depth: number) {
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
      visit(result.state, sim.step(x, edges.get(sim.key(state, m))!), depth - 1);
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
