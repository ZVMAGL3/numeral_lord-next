import { expect, it } from "vitest";
import { createMatchFromMapCode } from "@numeral-lord/core-content";
import map from "../../ai-challenge-map.json";
import { actionGraph } from "./action-graph.js";
import { plans } from "./search.js";
import { planner } from "./planner.js";
import { allocations, topAllocations } from "./allocations.js";

it("finds multi-point thresholds and ranks distinct distributions like enumeration", () => {
  const gain = [[0, 1, 2, 10, 10], [0, 4, 4, 4, 4], [0, 0, 7, 7, 7]];
  const plans = topAllocations(gain.map((gain, i) => ({ i, gain })), 4, 10);
  const exact = [];
  for (let i = 0; i <= 4; i++)
    for (let j = 0; j <= 4 - i; j++) exact.push(gain[0][i] + gain[1][j] + gain[2][4 - i - j]);
  expect(plans.map(plan => gain.reduce((v, row, i) => v + row[plan.filter(x => x === i).length], 0)))
    .toEqual(exact.sort((a, b) => b - a).slice(0, 10));
  expect(new Set(plans.map(plan => plan.join(","))).size).toBe(10);
  expect(plans.every(p => p.length === 4)).toBe(true);
});

it("sees a second attack through the square vacated by a counterattack", () => {
  const state = createMatchFromMapCode(JSON.stringify(map));
  const sample = Object.values(state.units)[0];
  state.units = {};
  for (const cell of Object.values(state.cells)) delete cell.unitId;
  function put(cellId, strength) {
    const id = "unit-" + cellId;
    state.cells[cellId].unitId = id;
    state.units[id] = { ...sample, id, cellId, ownerId: strength > 0 ? "player-1" : "player-2", strength: Math.abs(strength) };
  }
  for (const cell of ["3,3", "4,3", "4,2", "5,1", "5,0", "4,0"]) put(cell, 1);
  put("1,1", -1);
  put("3,0", -4);
  put("4,1", -1);
  state.turn.counterattacksUsed["4,2"] = 1;
  const sim = planner(state);
  const i = sim.idx.get("4,2");
  const ctx = sim.deployment(sim.root, 1);
  const [plan] = allocations(sim, sim.root, 1, 4, 100, 1);
  expect(ctx.pressure[i]).toBe(1);
  expect(ctx.guard.force[i]).toBe(4);
  expect(plan).toEqual([i, i, i, i]);
  expect(sim.root.a[i]).toBe(1);
  expect(sim.root.counter[i]).toBe(1);
});

it("commutes independent powered expansions without mutating persistent handoffs", () => {
  const state = createMatchFromMapCode(JSON.stringify(map));
  const sim = planner(state, { pointsOnly: true });
  const t = sim.root;
  for (let i = 0; i < sim.n; i++) if (t.a[i] > 0) t.a[i] = 3;
  const graph = actionGraph(sim, 1, sim.beginGraph());
  const moves = graph.moves(t).filter(m => t.p[m.i] && sim.land[m.j] && !sim.base[m.j] && !t.a[m.j]);
  const a = moves[0], b = moves.find(m => m.i !== a.i && m.j !== a.j);
  const first = graph.step(t, a), other = graph.step(t, b);
  const ab = graph.step(first, graph.moves(first).find(m => m.code === b.code), t, a.code);
  const ba = graph.step(other, graph.moves(other).find(m => m.code === a.code), t, b.code);
  expect(ab).toBe(ba);
  expect(sim.stats.commutations).toBe(1);
  expect(ab.a).toEqual(sim.apply(other, a.i, a.j).a);
  const saved = plans(sim, t, 1, 3, 500, 2);
  expect(saved.length).toBeGreaterThan(0);
  const copy = structuredClone(saved);
  plans(sim, saved[0].t, -1, 4, 1200, 2);
  expect(saved).toEqual(copy);
});
