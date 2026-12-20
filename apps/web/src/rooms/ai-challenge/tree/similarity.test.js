import { expect, it } from "vitest";
import { suggest } from "./similarity.js";

it("borrows only locally unchanged legal moves from nearby predicted turns", () => {
  const root = { a: [3, 0, 1, 2, -2, -9], p: [1, 0, 1, 1, 1, 1] };
  const sim = { root, n: 6, base: [true, false, false, false, false, true],
    adj: [[1], [0, 2], [1, 3], [2, 4], [3, 5], [4]] };
  function check(change) {
    const t = structuredClone(root);
    change(t);
    const hints = new Map([[1, 0.4]]);
    const reply = { t, kids: [{ first: 1, n: 4 }, { first: 7, n: 20 }] };
    suggest(sim, [reply], new Set([1]), hints);
    expect(hints.size).toBe(1);
    return hints.get(1);
  }
  expect(check(t => t.a[4]--)).toBeGreaterThan(0.4);
  expect(check(t => t.a[2]++)).toBe(0.4);
  expect(check(t => t.p[2] = 0)).toBe(0.4);
  expect(check(t => t.a[5] = 9)).toBe(0.4);
});
