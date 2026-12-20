import { test } from "node:test";
import assert from "node:assert/strict";
import { expandLayer } from "./expand-layer.mjs";

function run(edges, starts, depth) {
  const visits = [];
  const graph = {
    *pages(id) {
      visits.push(id);
      for (const edge of edges[id]) yield Int32Array.from(edge);
    }
  };
  const rows = starts.map(([id, left]) => ({ child: { id, x: {} }, left, ends: new Set() }));
  const work = expandLayer(graph, rows, depth, (row, id) => row.ends.add(id));
  for (const _ of work) { /* resume at every page */ }
  return { visits, ends: rows.map(r => [...r.ends].sort((a,b) => a-b)) };
}

test("a direct pass waits for all purchase paths to merge before the next turn", () => {
  const result = run({
    1: [[5, 1], [6, 1]], 2: [[5, 1], [7, 1]],
    5: [[50, 1]], 6: [[60, 1]], 7: [[70, 1]]
  }, [[5, 1], [1, 2], [2, 2]], 2);
  assert.deepEqual(result.visits, [1, 2, 5, 6, 7]);
  assert.deepEqual(result.ends, [[50], [50, 60], [50, 70]]);
});

test("late origins propagate through converging actions, terminals and repeated states", () => {
  const result = run({
    1: [[3, 0]], 2: [[4, 0]], 4: [[3, 0]],
    3: [[8, 2], [9, 1]], 9: [[9, 1]]
  }, [[1, 3], [2, 3]], 3);
  assert.deepEqual(result.ends, [[8, 9], [8, 9]]);
  assert.equal(result.visits.filter(id => id === 9).length, 2);
});

test("reports intermediate descendants from distant ID ranges before reaching leaves", () => {
  const rows = [1, 2].map(id => ({ child: { id, x: {} }, left: 2 }));
  const discovered = new Set();
  const graph = {
    *pages(id) {
      if (id <= 2) {
        for (let j = 0; j < 512; j++) yield [id * 512 + j, 1];
      } else if (id < 2000) yield [id + 2000, 0];
      else yield [id + 2000, 1];
    }
  };
  const work = expandLayer(graph, rows, 2, () => assert.fail("too early"),
    (id, mask) => { if (id >= 2000) discovered.add(mask); });
  for (let i = 0; i < 1028; i++) work.next();
  assert.deepEqual(discovered, new Set([1n, 2n]));
});
