import { expect, it } from "vitest";
import { topAllocations } from "./allocations.js";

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
