import { expect, it } from "vitest";
import { createMatchFromMapCode } from "@numeral-lord/core-content";
import map from "../../ai-challenge-map.json";
import { planner } from "./planner.js";

it("keeps partial reinforcement and temporary action buffers out of handoffs", () => {
  const sim = planner(createMatchFromMapCode(JSON.stringify(map)));
  const { machine: m, root } = sim;
  const turn = m.start(root, 1, 2, true);
  const move = sim.actions(root, 1)[0];
  const out = m.apply(root, move.i, move.j, m.slot(0));
  expect(out.a).toEqual(m.apply(root, move.i, move.j).a);
  expect(() => m.handoff(turn, out, 2)).toThrow();
  m.stop(turn);
  expect(() => m.finish(turn, out)).toThrow();
  const i = out.a.findIndex((v, j) => v > 0 && out.p[j]);
  expect(m.reinforce(out, 1, 2, [i], 100)).toBeUndefined();
  expect(m.reinforce(out, 1, 2, [i, i], 3)).toBeUndefined();
  const paid = m.reinforce(out, 1, 2, [i, i], 100);
  const saved = m.handoff(turn, paid, 2);
  const child = m.successor({ t: saved, winner: 0 }, 1, 3);
  expect(child.side).toBe(-1);
  expect(child.funds).toBe(3 + saved.a.reduce((v, x, j) => v + (x < 0 ? saved.p[j] : 0), 0));
  expect(saved.spent.some(Boolean) || saved.counter.some(Boolean)).toBe(false);
  out.p.fill(0);
  expect(saved.p[i]).toBe(1);
  expect(m.metrics().purchaseBatches).toBe(1);
});
