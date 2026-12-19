import { expect, it } from "vitest";
import { createMatchFromMapDefinition, type MapSoldier } from "../../core-content/src/map-code.js";
import { coreTerrainCatalog as terrains, coreTerrainMod } from "../../core-content/src/terrains.js";
import { coreUnitCatalog as units } from "../../core-content/src/units.js";
import { coreMatchConditionCatalog as conditions } from "../../core-content/src/match-conditions.js";
import { TEST_MAP_DEFINITION } from "../../core-content/test-fixtures/maps.js";
import { createRoamerSimulation, type RoamerPosition } from "./roamer.js";
import { getPoweredUnitIds } from "./engine.js";
import { applyIntent, getLegalIntents } from "./simulation.js";
import type { GameState } from "./state.js";
import { optimizeSequence, positionValue, powerCuts, projectForce } from "./position-model.js";

function setup(terrain: string, soldiers: MapSoldier[], columns = terrain.length) {
  const state = createMatchFromMapDefinition({
    ...TEST_MAP_DEFINITION, columns, terrain,
    terrainLegend: { S: "core/stronghold", M: "core/plain", O: "core/ocean" },
    requiredTerrainModIds: [], soldiers
  });
  const sim = createRoamerSimulation(state, {
    patterns: coreTerrainMod.spatialPatterns ?? [], rules: coreTerrainMod.rules ?? []
  });
  function replay(line: readonly string[]) {
    let s = state;
    for (const [i, key] of line.entries()) {
      const intent = getLegalIntents(s, terrains, units).find(m => sim.key(s, m) === key)!;
      const result = applyIntent(s, intent, "verify-" + i, terrains, units, conditions);
      if (!result.accepted) throw Error(result.error.code);
      s = result.state;
    }
    return s;
  }
  return { state, sim, replay };
}

it("computes every single cut like full supply recomputation, including cycles and alternate anchors", () => {
  for (let mask = 0; mask < 64; mask++) {
    const soldiers: MapSoldier[] = [[0, 1, 2], [8, 2, 2], [6, 1, 1]];
    for (const [bit, i] of [1,2,3,4,5,7].entries()) soldiers.push([i, mask & (1 << bit) ? 1 : 2, 1]);
    const { sim, state } = setup("SMMMMMSMS", soldiers, 3);
    const cuts = powerCuts(sim, sim.root);
    const before = getPoweredUnitIds(state, terrains);
    for (const [i, id] of sim.cells.entries()) {
      const { unitId, ...empty } = state.cells[id]!;
      const remaining = { ...state.units };
      delete remaining[unitId!];
      const after = getPoweredUnitIds({ ...state, units: remaining, cells: { ...state.cells, [id]: empty } }, terrains);
      expect(cuts[i]).toBe(before.size - after.size - Number(before.has(unitId!)));
    }
  }
});

it("prices only exposed cuts, separates reserves and distinguishes exhausted attackers", () => {
  const { sim } = setup("SMMMS", [[0,1,4],[1,2,2],[2,2,1],[3,2,1],[4,2,1]]);
  const x = sim.root;
  const report = positionValue(sim, x);
  expect(report.cuts[1]).toBe(0);
  expect(report.rival.risk).toBe(1);
  expect(report.own.risk).toBe(0);
  expect(report.own.value).toBe(4 + x.funds[1]! + 1);
  const spent = x.t.spent.slice();
  spent[0] = 1;
  expect(positionValue(sim, { ...x, t: { ...x.t, spent } }).rival.risk).toBe(0);
  const flipped = { ...x, side: -1, funds: { 1: x.funds[-1]!, [-1]: x.funds[1]! },
    t: { ...x.t, a: x.t.a.map(v => -v) } };
  expect(positionValue(sim, flipped).score).toBe(-report.score);
});

it("charges the simultaneous supply penalty only once per disconnected stack", () => {
  const { sim, replay } = setup("SMMMSMMMMM", [[0,2,1],[1,2,1],[2,2,1],[3,2,2],[4,1,1],[7,1,4]], 5);
  const x = sim.root;
  expect(positionValue(sim, x).rival.risk).toBe(5);
  expect(powerCuts(sim, x)[1]).toBe(2);
  const after = replay(["attack-unit|2,1|1,0"]);
  expect(after.cells[sim.cells[2]!]!.unitId).toBeUndefined();
  expect(after.units[after.cells[sim.cells[3]!]!.unitId!]!.strength).toBe(1);
});

it("measures actual strike and arrival separately and stops on an ocean exit", () => {
  const { sim, replay } = setup("SMMS", [[0,1,7],[3,2,1]]);
  const r = projectForce(sim, sim.root, { commands: 4, transitions: 500 });
  expect(r.complete).toBe(true);
  expect(r.targets[2]!.arrival?.amount).toBe(5);
  // Entering the hostile anchor zone ends the advancing stack's action.
  expect(r.targets[3]!.strike).toBeUndefined();
  const end = replay(r.targets[2]!.arrival!.line);
  expect(end.units[end.cells[sim.cells[2]!]!.unitId!]!.strength).toBe(5);
  const sea = setup("SOMMMS", [[0,1,8],[5,2,1]]).sim;
  const projected = projectForce(sea, sea.root, { commands: 5, transitions: 300 });
  expect(projected.targets[2]!.arrival?.amount).toBe(6);
  expect(projected.targets[3]!.arrival).toBeUndefined();
  const duel = setup("SS", [[0,1,5],[1,2,2]]).sim;
  const hit = projectForce(duel, duel.root, { commands: 1, transitions: 5 });
  expect(hit.targets[1]!.strike?.amount).toBe(4);
  expect(hit.targets[1]!.arrival?.amount).toBe(2);
});

it("matches exhaustive native force maxima and replays every witness", () => {
  for (const terrain of ["SMMMMS", "SOMMMS", "SMMOMS"]) {
    const { sim, state, replay } = setup(terrain, [[0,1,4],[3,1,3],[2,2,2],[5,2,1]], 3);
    const result = projectForce(sim, sim.root, { commands: 3, transitions: 5000 });
    expect(result.complete).toBe(true);
    const hits = sim.cells.map(() => 0), arrivals = hits.slice();
    function walk(s: GameState, depth: number) {
      if (!depth || s.turn.phase !== "action") return;
      const powered = getPoweredUnitIds(s, terrains);
      for (const m of getLegalIntents(s, terrains, units)) {
        if (m.type !== "move-unit" && m.type !== "attack-unit") continue;
        const id = m.type === "move-unit" ? m.destinationId : m.targetId;
        const i = sim.cells.indexOf(id);
        const child = applyIntent(s, m, "walk-" + depth, terrains, units, conditions);
        if (!child.accepted) throw Error(child.error.code);
        if (m.type === "attack-unit") {
          hits[i] = Math.max(hits[i]!, s.units[m.unitId]!.strength - Number(powered.has(m.unitId)));
        }
        const u = child.state.units[child.state.cells[id]!.unitId!];
        if (u?.ownerId === s.turn.currentPlayerId) arrivals[i] = Math.max(arrivals[i]!, u.strength);
        walk(child.state, depth - 1);
      }
    }
    walk(state, 3);
    for (const [i, target] of result.targets.entries()) {
      expect(target.strike?.amount ?? 0).toBe(hits[i]);
      expect(target.arrival?.amount ?? 0).toBe(arrivals[i]);
      if (target.strike) replay(target.strike.line);
      if (target.arrival) replay(target.arrival.line);
    }
  }
});

it("finds the winning order when the anchor must not attack first", () => {
  const { sim, replay, state } = setup("SSMM", [[0,1,3],[1,2,3],[3,1,2]], 2);
  const answer = optimizeSequence(sim, sim.root, { commands: 2, transitions: 500 });
  expect(answer.exact).toBe(true);
  expect(answer.lower).toBe(Infinity);
  expect(answer.line).toHaveLength(2);
  expect(answer.line![0]).toBe("attack-unit|1,1|1,0");
  expect(replay(answer.line!).result?.winningTeamIds).toEqual([state.players[state.turn.currentPlayerId]!.teamId]);
  expect(replay(["attack-unit|0,0|1,0"]).result?.winningTeamIds).not.toEqual([state.players[state.turn.currentPlayerId]!.teamId]);
});

it("matches unmerged official command trees across handoffs and bounds interrupted searches", () => {
  const { sim, state } = setup("SMMMS", [[0,1,3],[1,1,2],[4,2,3]]);
  function oracle(s: GameState, left: number): number {
    if (s.result) return s.result.winningTeamIds.includes(state.players[state.turn.currentPlayerId]!.teamId) ? Infinity : -Infinity;
    if (!left) return Object.values(s.units).reduce((v,u) => v + sim.sign(u.ownerId) * u.strength, 0);
    const choose = s.turn.currentPlayerId === state.turn.currentPlayerId ? Math.max : Math.min;
    return choose(...getLegalIntents(s, terrains, units).map(m => {
      const child = applyIntent(s, m, "check-" + left, terrains, units, conditions);
      if (!child.accepted) throw Error(child.error.code);
      return oracle(child.state, left - 1);
    }));
  }
  const material = (x: RoamerPosition) => x.t.a.reduce((v, a) => v + a, 0);
  const reference = oracle(state, 5);
  const answer = optimizeSequence(sim, sim.root, { commands: 5, transitions: 10000 }, material);
  expect(answer.hits).toBeGreaterThan(0);
  expect(answer.lower).toBe(reference);
  expect(answer.upper).toBe(reference);
  for (const transitions of [0, 2, 7, 12]) {
    const limits = { commands: 5, transitions };
    const partial = optimizeSequence(sim, sim.root, limits, material);
    expect(partial.lower).toBeLessThanOrEqual(reference);
    expect(partial.upper).toBeGreaterThanOrEqual(reference);
    expect(partial.line).toBeUndefined();
    expect(partial.transitions).toBe(transitions);
  }
  expect(projectForce(sim, sim.root, { commands: 2, transitions: 0 }).complete).toBe(false);
});
