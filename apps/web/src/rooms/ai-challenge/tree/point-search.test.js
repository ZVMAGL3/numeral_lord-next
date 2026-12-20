import { expect, it } from "vitest";
import { balance, solve } from "./point-search.js";

it("backs up the worst reply and preserves the last complete pair on interruption", () => {
  const stats = { hits: 0, cutoffs: 0 };
  const edge = next => ({ next });
  const reply = (...values) => edge({ side: -1, kids: values.map(points => edge({ side: 1, points })) });
  const safe = reply(0.2, 0.4);
  const trap = reply(0.9, -0.4);
  const root = { side: 1, kids: [trap, safe] };
  const result = solve(root, () => [], () => true, 8, stats);
  expect(result.depth).toBe(2);
  expect(result.edge).toBe(safe);
  expect(result.score).toBe(0.2);
  expect(balance({ a: [6, 0, -4] })).toBeCloseTo(0.2);
});

it("matches exhaustive minimax through four rounds with shared descendants", () => {
  const stats = { hits: 0, cutoffs: 0 };
  const levels = Array.from({ length: 9 }, (_, d) =>
    Array.from({ length: 7 }, (_, i) => ({ side: d % 2 ? -1 : 1, points: (i - 3) / 5, i, d })));
  const expand = ({ i, d }) => [0, 1, 2].map(j => ({ next: levels[d + 1][(2 * i + j) % 7] }));
  const exact = n => n.d === 8 ? n.points :
    (n.side === 1 ? Math.max : Math.min)(...expand(n).map(e => exact(e.next)));
  const root = levels[0][0];
  const result = solve(root, expand, () => true, 8, stats);
  expect(result.depth).toBe(8);
  expect(result.score).toBe(exact(root));
  expect(stats.cutoffs).toBeGreaterThan(0);
  expect(stats.hits).toBeGreaterThan(0);
});
