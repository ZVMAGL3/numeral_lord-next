import { IdSet } from "./rust/id-set";
import { createGraph, solveRoots } from "./rust/graph";
import { readFile } from "node:fs/promises";
import { coreTerrainMod, coreMatchConditionCatalog, coreTerrainCatalog, coreUnitCatalog, createMatchFromMapDefinition, createMatchFromMapCode } from "@numeral-lord/core-content";
import { createRoamerSimulation, applyIntent, getLegalIntents, toCellId } from "@numeral-lord/game-core";
import { expect, it, vi } from "vitest";
import { aiChallengeMap } from "../ai-match";
import { chooseAiIntent } from "./tree/choose.js";
import { createTurnQueue } from "./turn-queue";
import { chooseChallengeMove } from "./choose-move";

vi.mock("./rust/point.wasm?url&inline", async () => {
  const bytes = await readFile(new URL("./rust/point.wasm", import.meta.url));
  return { default: "data:application/wasm;base64," + bytes.toString("base64") };
});

it("plays both seats and phases without loading neural policy weights", async () => {
  const fetchWeights = vi.fn();
  vi.stubGlobal("fetch", fetchWeights);
  try {
    let state = createMatchFromMapCode(aiChallengeMap.code);
    const phases = new Set<string>();
    for (let i = 0; i < 12; i++) {
      phases.add(state.players[state.turn.currentPlayerId]!.seat + "/" + state.turn.phase);
      const intent = await chooseChallengeMove(state, coreTerrainCatalog, true, 500);
      expect(getLegalIntents(state, coreTerrainCatalog, coreUnitCatalog)).toContainEqual(intent);
      const result = applyIntent(state, intent!, "g2-" + i, coreTerrainCatalog, coreUnitCatalog, coreMatchConditionCatalog);
      if (!result.accepted) throw new Error("Challenge returned an illegal move");
      state = result.state;
    }
    expect(phases.size).toBe(4);
    expect(fetchWeights).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
}, 20_000);

it("returns a legal command outside the standard rules", async () => {
  const root = createMatchFromMapCode(aiChallengeMap.code);
  const state = { ...root, settings: { ...root.settings, friendlyFire: true } };
  const intent = await chooseChallengeMove(state, coreTerrainCatalog, true, 500);
  expect(getLegalIntents(state, coreTerrainCatalog, coreUnitCatalog)).toContainEqual(intent);
});

it("strikes with the supporting stack before risking the last anchor", async () => {
  let state = createMatchFromMapDefinition({
    version: 1, id: "ordered-assault", name: "Ordered assault", columns: 9,
    terrain: "SS" + "M".repeat(79), terrainLegend: { S: "core/stronghold", M: "core/plain" },
    requiredTerrainModIds: [], players: 2, teams: [1, 2],
    soldiers: [[0, 1, 3], [1, 2, 3], [10, 1, 2]],
    matchConditionIds: ["core/lose-all-survival-anchors", "core/last-team-standing"]
  });
  const team = state.players[state.turn.currentPlayerId]!.teamId;
  for (const index of [1, 0]) {
    const from = toCellId({ column: index, row: index });
    const move = await chooseChallengeMove(state, coreTerrainCatalog, true, 500);
    expect(move).toEqual({ type: "attack-unit", unitId: state.cells[from]!.unitId, targetId: "1,0" });
    const result = applyIntent(state, move!, "strike-" + from, coreTerrainCatalog, coreUnitCatalog, coreMatchConditionCatalog);
    if (!result.accepted) throw new Error(result.error.code);
    state = result.state;
  }
  expect(state.result?.winningTeamIds).toContain(team);
});

it("compares opponent replies after round nine before spending the last point", () => {
  const initial = createMatchFromMapDefinition({
    version: 1, id: "defense", name: "Defense", columns: 3,
    terrain: "MSS", terrainLegend: { S: "core/stronghold", M: "core/plain" },
    requiredTerrainModIds: [], players: 2, teams: [1, 2],
    soldiers: [[0, 1, 1], [1, 1, 2], [2, 2, 3]],
    matchConditionIds: ["core/lose-all-survival-anchors", "core/last-team-standing"]
  });
  const actor = initial.turn.currentPlayerId;
  const state = { ...initial, turn: { ...initial.turn, round: 12, phase: "reinforcement" as const },
    players: { ...initial.players, [actor]: { ...initial.players[actor]!, reinforcementPoints: 1 } } };
  const inspect = vi.fn();
  const move = chooseAiIntent(state, coreTerrainCatalog, coreUnitCatalog, coreMatchConditionCatalog,
    { maxNodes: 2400, inspect });
  expect(move).toEqual({ type: "reinforce-unit", unitId: state.cells[toCellId({ column: 1, row: 0 })]!.unitId });
  expect(inspect).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ score: -1 })]), expect.any(Number));
});

it("retains the ordered turn across commands and drops a stale continuation", () => {
  const state = createMatchFromMapCode(aiChallengeMap.code);
  const queue = createTurnQueue();
  const plan = { moves: [], buys: Array(state.players[state.turn.currentPlayerId]!.reinforcementPoints).fill(10), winner: 0 };
  queue.prepare(state, coreTerrainCatalog, plan);
  const stop = queue.take(state, coreTerrainCatalog);
  expect(stop).toEqual({ type: "end-action-phase" });
  const step = applyIntent(state, stop!, "real-command", coreTerrainCatalog, coreUnitCatalog, coreMatchConditionCatalog);
  if (!step.accepted) throw new Error(step.error.code);
  expect(queue.take(structuredClone(step.state), coreTerrainCatalog)?.type).toBe("reinforce-unit");
  queue.prepare(state, coreTerrainCatalog, plan);
  queue.take(state, coreTerrainCatalog);
  expect(queue.take({ ...step.state, sequence: 1000 }, coreTerrainCatalog)).toBeUndefined();
  expect(queue.take(step.state, coreTerrainCatalog)).toBeUndefined();
});

it("advances to the actual action subtree and keeps shared visit counts", () => {
  const state = createMatchFromMapCode(aiChallengeMap.code);
  const queue = createTurnQueue();
  const funds = state.players[state.turn.currentPlayerId]!.reinforcementPoints;
  const line = (index: number, visits: number) => ({
    moves: [], buys: Array(funds).fill(index), winner: 0, visits
  });
  queue.prepare(state, coreTerrainCatalog, line(10, 3), [line(11, 7)]);
  expect(queue.stats()).toEqual({ visits: 10, branches: 1 });
  function play(before: typeof state, intent: NonNullable<ReturnType<typeof queue.take>>) {
    const result = applyIntent(before, intent, "actual", coreTerrainCatalog, coreUnitCatalog, coreMatchConditionCatalog);
    if (!result.accepted) throw new Error(result.error.code);
    return result.state;
  }
  const buying = play(state, queue.take(state, coreTerrainCatalog)!);
  const next = queue.take(buying, coreTerrainCatalog);
  expect(queue.stats()).toEqual({ visits: 10, branches: 2 });
  expect(next).toEqual({ type: "reinforce-unit", unitId: Object.values(state.cells)[11]!.unitId });
  const other = { type: "reinforce-unit" as const, unitId: Object.values(state.cells)[10]!.unitId! };
  expect(queue.take(play(buying, other), coreTerrainCatalog)).toEqual(other);
  expect(queue.stats().visits).toBe(3);
});

it("shares action edges and reinforcement analysis across competing turn plans", () => {
  const state = createMatchFromMapCode(aiChallengeMap.code);
  const totals: Record<string, number> = {};
  chooseAiIntent(state, coreTerrainCatalog, coreUnitCatalog, coreMatchConditionCatalog, {
    maxNodes: 12000, metrics: counts => Object.assign(totals, counts),
    inspect: turns => {
      expect(turns.length).toBeGreaterThan(1);
      for (const turn of turns) {
        expect(turn.winProbability).toBeCloseTo((turn.score + 1) / 2);
        expect(turn.winProbability).toBeGreaterThanOrEqual(0);
        expect(turn.winProbability).toBeLessThanOrEqual(1);
        expect(turn.visits).toBeGreaterThanOrEqual(0);
      }
    }
  });
  expect(totals.mergedPurchases).toBeGreaterThan(0);
  expect(totals.deploymentHits).toBeGreaterThan(0);
  expect(totals.cutHits).toBeGreaterThan(0);
  expect(totals.scoreHits).toBeGreaterThan(0);
});

it("checks the last purchase against every reply and discards incomplete comparisons", async () => {
  const initial = createMatchFromMapDefinition({
    version: 1, id: "defense", name: "Defense", columns: 9,
    terrain: "MSS" + "M".repeat(78), terrainLegend: { S: "core/stronghold", M: "core/plain" },
    requiredTerrainModIds: [], players: 2, teams: [1, 2],
    soldiers: [[0, 1, 1], [1, 1, 2], [2, 2, 3]],
    matchConditionIds: ["core/lose-all-survival-anchors", "core/last-team-standing"]
  });
  const actor = initial.turn.currentPlayerId;
  const state = { ...initial, turn: { ...initial.turn, round: 12, phase: "reinforcement" as const },
    players: { ...initial.players, [actor]: { ...initial.players[actor]!, reinforcementPoints: 1 } } };

  const sim = createRoamerSimulation(state, { patterns: coreTerrainMod.spatialPatterns ?? [], rules: coreTerrainMod.rules ?? [] });
  const graph = createGraph(new Uint8Array(await readFile(new URL("./rust/point.wasm", import.meta.url))));
  const keys = getLegalIntents(state, coreTerrainCatalog, coreUnitCatalog).map(m => sim.key(state, m));
  const deadline = performance.now() + 1000;
  expect(solveRoots(graph, sim, keys, deadline, 1)?.scores).toEqual(keys.map(() => 0));
  const expected = { type: "reinforce-unit" as const, unitId: state.cells[toCellId({ column: 1, row: 0 })]!.unitId! };
  expect(solveRoots(graph, sim, keys, deadline, 5000, 2)?.scores).toEqual(keys.map(k => k === sim.key(state, expected) ? 0 : -1));
  expect(await chooseChallengeMove(state, coreTerrainCatalog, true, 500)).toEqual(expected);
});

async function fixedGraph() {
  const state = createMatchFromMapDefinition({
    version: 1, id: "diamonds", name: "Diamonds", columns: 9,
    terrain: "S" + "M".repeat(7) + "S" + "M".repeat(71) + "S",
    terrainLegend: { S: "core/stronghold", M: "core/plain" },
    requiredTerrainModIds: [], players: 2, teams: [1, 2],
    soldiers: [[0, 1, 2], [8, 1, 2], [80, 2, 1]],
    matchConditionIds: ["core/lose-all-survival-anchors", "core/last-team-standing"]
  });
  const sim = createRoamerSimulation(state, { patterns: coreTerrainMod.spatialPatterns ?? [], rules: coreTerrainMod.rules ?? [] });
  const graph = createGraph(new Uint8Array(await readFile(new URL("./rust/point.wasm", import.meta.url))));
  return { graph, sim, state };
}

it("shares commuting moves and matches every two-handoff endpoint of unpruned play", async () => {
  const { graph, sim } = await fixedGraph();
  const { id } = graph.position(sim, []);
  expect(graph.evaluate(id, 2, 0)).toBeNaN();
  expect(graph.evaluate(id, 2, 2000)).toBe(0);
  expect(graph.metrics().diamonds).toBeGreaterThan(0);
  const before = graph.metrics();
  expect(graph.evaluate(id, 2, 100)).toBe(0);
  expect(graph.metrics().hits).toBe(before.hits! + 1);
  const actual = new Set<number>();
  function collect(node: number, left: number) {
    for (const edges of graph.pages(node)) {
      for (let i = 0; i < edges.length; i += 2) {
        const next = edges[i]!, flag = edges[i + 1]!;
        if (flag === 2 || flag === left) actual.add(next);
        else collect(next, left - flag);
      }
    }
  }
  collect(id, 2);
  const expected = new Set<number>();
  function visit(x: typeof sim.root, left: number) {
    if (!left || x.winner) {
      expected.add(graph.position(sim, [], x.side, false, x).id);
      return;
    }
    const keys = [...sim.legal(x).keys()];
    const { children } = graph.position(sim, keys, x.side, false, x);
    for (const [i, edge] of [...sim.legal(x).values()].entries()) {
      const y = sim.step(x, edge);
      expect(children[i], keys[i]).toBe(graph.position(sim, [], y.side, false, y).id);
      visit(y, left - Number(y.side !== x.side));
    }
  }
  visit(sim.root, 2);
  expect(expected.size).toBe(292);
  expect(actual).toEqual(expected);
});

it("enumerates every partial allocation and continues over a page boundary", async () => {
  const { graph, sim } = await fixedGraph();
  const x = sim.step(sim.root, sim.legal(sim.root).get("end-action-phase")!);
  x.funds[1] = 22;
  const { id } = graph.position(sim, [], 1, false, x);
  const ids = new Set<number>();
  for (const page of graph.pages(id)) {
    for (let i = 0; i < page.length; i += 2) {
      expect(page[i + 1]).toBe(1);
      ids.add(page[i]!);
    }
  }
  expect(ids.size).toBe(276); // C(22 + 2, 2), including saving all 22
});

it("preserves sparse, mixed and full outcome pages across duplicate arrivals", () => {
  const ends = new IdSet();
  const ids = Array.from({ length: 256 }, (_, i) => (i * 73) % 256);
  const expected = new Set<number>();
  for (const id of [0xffffffff, 511, 256, 1024, ...ids, ...ids]) {
    expect(ends.has(id)).toBe(expected.has(id));
    expect(ends.add(id)).toBe(!expected.has(id));
    expected.add(id);
    expect(ends.size).toBe(expected.size);
    expect(new Set(ends)).toEqual(expected);
  }
});

it("preserves wide signed troops and counters on empty cells in the packed pool", async () => {
  const { graph, sim } = await fixedGraph();
  const x = sim.root;
  graph.position(sim, []);
  expect(graph.metrics().cellBytes).toBe(7);
  x.t.a[0] = 999999;
  x.t.a[80] = -999999;
  x.t.counter[40] = 6;
  const id = graph.position(sim, []).id;
  x.t.counter[40] = 0;
  expect(graph.position(sim, []).id).not.toBe(id);
  x.t.counter[40] = 6;
  expect(graph.position(sim, []).id).toBe(id);
});

it("matches unpruned attacks, counters and automatic stops for each first command", async () => {
  const { graph, sim } = await fixedGraph();
  const root = sim.root;
  root.funds[1] = 0;
  root.t.a[1] = -3;
  root.t.a[7] = -3;
  root.t.a[40] = 1;
  const legal = sim.legal(root);
  const { children } = graph.position(sim, [...legal.keys()]);
  for (const [i, edge] of [...legal.values()].entries()) {
    const expected = new Set<number>(), actual = new Set<number>();
    function visit(x: typeof root): number {
      if (x.winner || x.side !== root.side) {
        expected.add(graph.position(sim, [], x.side, false, x).id);
        return x.winner;
      }
      return Math.max(...[...sim.legal(x).values()].map(m => visit(sim.step(x, m))));
    }
    function collect(id: number) {
      for (const page of graph.pages(id)) {
        for (let j = 0; j < page.length; j += 2) {
          if (page[j + 1]) actual.add(page[j]!);
          else collect(page[j]!);
        }
      }
    }
    const value = visit(sim.step(root, edge));
    const id = children[i]!;
    expect(graph.evaluate(id, 1, 1000)).toBe(value);
    collect(id);
    expect(actual).toEqual(expected);
  }
  expect(graph.metrics().diamonds).toBeGreaterThan(0);
});

it("resumes inside an action pair page and emits each commuting pair once", async () => {
  const { graph, sim } = await fixedGraph();
  for (const i of [20, 24, 56, 60]) sim.root.t.a[i] = 1;
  const { id } = graph.position(sim, []);
  const pages = [...graph.pages(id)];
  expect(pages.length).toBeGreaterThan(1);
  const actual = pages.flatMap(page => [...page.filter((_, i) => !(i % 2))]);
  const expected = new Set<number>();
  for (const edge of sim.legal(sim.root).values()) {
    const x = sim.step(sim.root, edge);
    const targets = x.phase === "action" ? [...sim.legal(x).values()].map(e => sim.step(x, e)) : [x];
    for (const y of targets) expected.add(graph.position(sim, [], y.side, false, y).id);
  }
  expect(new Set(actual)).toEqual(expected);
  expect(actual.length).toBe(expected.size);
});

it("spends a legal reinforcement even with no thinking time left", async () => {
  const initial = createMatchFromMapCode(aiChallengeMap.code);
  const move = getLegalIntents(initial, coreTerrainCatalog, coreUnitCatalog)
    .find(m => m.type === "move-unit" && m.destinationId === "0,2")!;
  const result = applyIntent(initial, move, "trial", coreTerrainCatalog, coreUnitCatalog, coreMatchConditionCatalog);
  if (!result.accepted) throw new Error(result.error.code);
  const state = result.state;
  expect(state.turn.phase).toBe("reinforcement");
  for (const ms of [0, 99, 500]) {
    const choice = await chooseChallengeMove(state, coreTerrainCatalog, true, ms);
    expect(choice?.type).toBe("reinforce-unit");
    expect(getLegalIntents(state, coreTerrainCatalog, coreUnitCatalog)).toContainEqual(choice);
  }
});

it("keeps display estimates separate from exact proofs in both cache orders", async () => {
  const { graph, sim } = await fixedGraph();
  const x = sim.step(sim.root, sim.legal(sim.root).get("end-action-phase")!);
  x.funds[1] = 3;
  for (const first of [true, false]) {
    const { id } = graph.position(sim, [], 1, true, x);
    if (first) expect(graph.evaluate(id, 1, 100)).toBe(0);
    expect(graph.estimate(id, 1, 0)).toBeNaN();
    expect(graph.estimate(id, 1, 100)).toBeCloseTo(6 / 8);
    expect(graph.evaluate(id, 1, 100)).toBe(0);
    expect(graph.estimate(id, 1, 100)).toBeCloseTo(6 / 8);
  }
});

it("compares every individual instruction with the rules across both seats, purchases and repeated orders", async () => {
  const { sim } = await fixedGraph();
  const graph = createGraph(new Uint8Array(await readFile(new URL("./rust/point.wasm", import.meta.url))), true);
  const visited = new Set<number>();
  const { id } = graph.position(sim, []);
  expect(graph.estimate(id, 2, 100)).toBeNaN();
  expect(graph.metrics().edges).toBe(0);
  function check(x: typeof sim.root, left: number) {
    const node = graph.position(sim, [], x.side, false, x).id;
    const key = node * 3 + left;
    if (visited.has(key) || !left || x.winner) return;
    visited.add(key);
    const legal = sim.legal(x);
    const links = graph.commands(node, true);
    const count = graph.metrics().edges;
    expect(graph.commands(node, true)).toEqual(links);
    expect(graph.metrics().edges).toBe(count);
    const { children } = graph.position(sim, [...legal.keys()], x.side, false, x);
    const expected = [];
    for (const [i, move] of [...legal.values()].entries()) {
      const y = sim.step(x, move);
      const child = graph.position(sim, [], y.side, false, y).id;
      expect(children[i]).toBe(child);
      const flip = Number(x.side !== y.side);
      expected.push(child * 4 + (y.winner ? 2 : flip));
      check(y, left - flip);
    }
    expect([...links].sort()).toEqual(expected.sort());
  }
  check(sim.root, 2);
  expect(visited.size).toBeGreaterThan(100);
  const edges = graph.metrics().edges;
  const score = graph.estimate(id, 2, 1000);
  expect(Number.isFinite(score)).toBe(true);
  expect(graph.cached(id, 2)).toBe(score);
  expect(graph.metrics().edges).toBe(edges);
  expect(graph.estimate(id, 2, 0)).toBe(score);
});

it("uses only complete material comparisons, preserving proofs on interruption", async () => {
  const { graph, sim } = await fixedGraph();
  const keys = [...sim.legal(sim.root).keys()];
  const deadline = performance.now() + 1000;
  const full = solveRoots(graph, sim, keys, deadline, 10000, 1)!;
  expect(full.estimateDepth).toBe(1);
  const interrupted = { ...graph, estimate: vi.fn().mockReturnValueOnce(0.99).mockReturnValue(NaN) };
  const partial = solveRoots(interrupted, sim, keys, deadline, 10000, 1)!;
  expect(partial.estimateDepth).toBe(0);
  expect(partial.estimates).toEqual(keys.map(() => 0));
  expect(partial.scores).toEqual(full.scores);
});

it("prefers a better complete unresolved estimate to the first legal command", async () => {
  const { sim, graph } = await fixedGraph();
  const x = sim.step(sim.root, sim.legal(sim.root).get("end-action-phase")!);
  x.funds[1] = 3;
  const position = { ...sim, root: x };
  const keys = [...sim.legal(x).keys()];
  const result = solveRoots(graph, position, keys, performance.now() + 1000, 10000, 1)!;
  expect(keys[0]).toBe("end-reinforcement-phase");
  expect(result.scores.every(v => v === 0)).toBe(true);
  expect(result.estimates[1]).toBeGreaterThan(result.estimates[0]!);
  expect(result.estimates[1]).toBeCloseTo(6 / 8);
});

it("matches exhaustive command minimax after bound hits, handoffs and root changes", async () => {
  const { graph, sim } = await fixedGraph();
  const atomic = createGraph(new Uint8Array(await readFile(new URL("./rust/point.wasm", import.meta.url))), true);
  const visited = new Set<string>();
  function expand(id: number, depth: number) {
    const key = id + "/" + depth;
    if (!depth || visited.has(key)) return;
    visited.add(key);
    for (const edge of atomic.commands(id, true)) {
      if ((edge & 3) !== 2) expand(edge >>> 2, depth - (edge & 1));
    }
  }
  const x = sim.root;
  for (const [red, green, points, depth] of [[2, 1, 1, 3], [2, 2, 2, 2], [1, 3, 2, 2]] as const) {
    x.t.a[0] = red;
    x.t.a[8] = 1;
    x.t.a[1] = -green;
    x.t.a[80] = -1;
    x.funds[1] = points;
    x.funds[-1] = 1;
    for (const side of [1, -1]) {
      const root = { ...x, side };
      const keys = [...sim.legal(root).keys()];
      const fast = graph.position(sim, keys, side, false, root);
      const full = atomic.position(sim, keys, side, false, root);
      expand(full.id, depth);
      // Warm the principal variation, then re-query descendants with
      // full windows after the parent may have cut them off.
      graph.estimate(fast.id, depth - 1, 2000);
      for (const [i, id] of [fast.id, ...fast.children].entries()) {
        const other = [full.id, ...full.children][i]!;
        const expected = atomic.estimate(other, depth, 2000);
        expect(Number.isFinite(expected)).toBe(true);
        expect(graph.estimate(id, depth, 2000)).toBe(expected);
        expect(graph.evaluate(id, depth, 2000)).toBe(Math.abs(expected) === 1 ? expected : 0);
      }
    }
  }
  expect(graph.metrics().cuts).toBeGreaterThan(0);
  expect(graph.metrics().ordered).toBeGreaterThan(0);
  expect(graph.metrics().grouped).toBeGreaterThan(0);
}, 20000);

it("checks tactical bounds and purchase partitions against full play on mixed coastal maps", async () => {
  const bytes = new Uint8Array(await readFile(new URL("./rust/point.wasm", import.meta.url)));
  const fast = createGraph(bytes);
  const full = createGraph(bytes, true);
  let seed = 8232;
  function pick(n: number) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return (seed >>> 8) % n;
  }
  for (let trial = 0; trial < 60; trial++) {
    const terrain = Array<string>(81).fill("B");
    const soldiers: [number, number, number][] = [];
    for (const [k, cell] of [0, 1, 2, 9, 10, 11, 18, 19, 20].entries()) {
      const hub = [0, 3, 6, 8].includes(k);
      terrain[cell] = hub ? "D" : pick(3) ? "A" : "E";
      if (hub || pick(2)) soldiers.push([cell, k === 0 ? 1 : k === 8 ? 2 : pick(2) + 1, pick(2) + 1]);
    }
    const state = createMatchFromMapDefinition({
      version: 1, id: "coast", name: "Coast", columns: 9,
      terrain: terrain.join(""), soldiers,
      terrainLegend: { A: "core/plain", B: "core/mountain", D: "core/stronghold", E: "core/ocean" },
      requiredTerrainModIds: [], players: 2, teams: [1, 2],
      matchConditionIds: ["core/lose-all-survival-anchors", "core/last-team-standing"]
    });
    const sim = createRoamerSimulation(state, { patterns: coreTerrainMod.spatialPatterns ?? [], rules: coreTerrainMod.rules ?? [] });
    const side = pick(2) ? 1 : -1;
    const phase = trial % 2 ? "reinforcement" as const : "action" as const;
    const root = { ...sim.root, side, phase };
    root.funds[1] = pick(2);
    root.funds[-1] = pick(2);
    const depth = trial % 5 === 0 ? 1 : 2;
    const a = fast.position(sim, [], side, true, root).id;
    const b = full.position(sim, [], side, true, root).id;
    const seen = new Set<number>();
    function expand(id: number, left: number) {
      const key = id * 3 + left;
      if (!left || seen.has(key)) return;
      seen.add(key);
      for (const edge of full.commands(id, true)) {
        if ((edge & 3) !== 2) expand(edge >>> 2, left - (edge & 1));
      }
    }
    expand(b, depth);
    const value = full.estimate(b, depth, 2000);
    expect(Number.isFinite(value)).toBe(true);
    expect(fast.estimate(a, depth, 2000), "trial " + trial).toBe(value);
  }
}, 20000);

it("matches exhaustive spending across separated sectors and four handoffs", async () => {
  const bytes = new Uint8Array(await readFile(new URL("./rust/point.wasm", import.meta.url)));
  const fast = createGraph(bytes);
  const full = createGraph(bytes, true);
  function compare(
    terrain: string, soldiers: [number, number, number][], side: number, depth: number, reset: boolean, funds = 2
  ) {
    const state = createMatchFromMapDefinition({
      version: 1, id: "sectors", name: "Sectors", columns: 9,
      terrain: terrain.padEnd(81, "B"), soldiers,
      terrainLegend: { A: "core/plain", B: "core/mountain", D: "core/stronghold", E: "core/ocean" },
      requiredTerrainModIds: [], players: 2, teams: [1, 2],
      matchConditionIds: ["core/lose-all-survival-anchors", "core/last-team-standing"]
    });
    const sim = createRoamerSimulation(state, { patterns: coreTerrainMod.spatialPatterns ?? [], rules: coreTerrainMod.rules ?? [] });
    const root = { ...sim.root, side, phase: "reinforcement" as const };
    root.funds[side] = funds;
    root.funds[-side] = 0;
    const a = fast.position(sim, [], side, reset, root).id;
    const b = full.position(sim, [], side, true, root).id;
    const visited = new Set<number>();
    function expand(id: number, left: number) {
      const key = id * (depth + 1) + left;
      if (!left || visited.has(key)) return;
      visited.add(key);
      for (const edge of full.commands(id, true)) {
        if ((edge & 3) !== 2) expand(edge >>> 2, left - (edge & 1));
      }
    }
    expand(b, depth);
    const expected = full.estimate(b, depth, 3000);
    expect(Number.isFinite(expected)).toBe(true);
    expect(fast.estimate(a, depth, 0)).toBeNaN();
    expect(fast.estimate(a, depth, 3000)).toBe(expected);
    expect(fast.metrics().states).toBeLessThan(full.metrics().states);
    return expected;
  }
  // A change at the isolated anchor must alter the global ratio without
  // invalidating the two local tables or fixing their shares of the budget.
  for (const strength of [1, 2]) {
    compare("DADBBBDAD".padEnd(72, "B") + "DBBBBBBBD",
      [[0,1,2],[1,1,2],[2,2,3],[6,1,3],[7,2,1],[8,2,2],[72,1,1],[80,2,strength]], -1, 2, strength === 1);
    expect(fast.metrics().sectors).toBeGreaterThan(0);
  }
  expect(fast.metrics().localHits).toBeGreaterThan(0);
  compare("DADBBBBBBAD", [[0,1,2],[2,2,2],[9,2,1],[10,2,1]], 1, 4, true);
  expect(fast.metrics().matrices).toBeGreaterThan(0);
  expect(fast.metrics().sharedSteps).toBeGreaterThan(0);
  expect(fast.metrics().adaptive).toBeGreaterThan(0);
  expect(full.metrics().matrices).toBe(0);
  // Adding inaccessible empty land exercises the wide-board solver.
  const wide = "DADBBBBBBAD".padEnd(63, "B") + "A".repeat(18);
  expect(compare(wide, [[0,1,2],[2,2,2],[9,2,1],[10,2,1]], 1, 4, true)).toBe(-0.5);
  expect(fast.metrics().covered).toBeGreaterThan(0);
  expect(fast.metrics().symbolic).toBeGreaterThan(0);
  expect(fast.metrics().reused).toBeGreaterThan(0);
  expect(fast.metrics().families).toBeGreaterThan(0);
  expect(fast.metrics().deferred).toBeGreaterThan(0);
  // The quiet expansion is a legal defense against every assignment.
  expect(compare(wide, [[0,1,2],[2,2,1],[9,1,1],[10,2,1]], 1, 4, true)).toBe(0.2);
  const { four = 0, narrowed = 0 } = fast.metrics();
  expect(four + narrowed).toBeGreaterThan(0);
  expect(compare(wide, [[0,1,2],[2,2,2],[9,1,2],[10,2,1]], -1, 4, true)).toBe(1 / 15);
  expect(fast.metrics().mixed).toBeGreaterThan(0);
  // A saved allocation can auto-pass. More troops at 7 unlock an attack
  // even while the remote anchor at 0 is still a free coordinate.
  const wake = compare("DBBBBBDAD".padEnd(36, "B") + "A".repeat(18) + "B".repeat(26) + "D",
    [[0,1,1],[6,2,1],[7,1,1],[8,1,1],[80,2,1]], 1, 3, true, 4);
  expect(wake).toBe(0.5);
  expect(fast.metrics().frozen).toBeGreaterThan(0);
  expect(full.metrics().symbolic).toBe(0);
  expect(full.metrics().sectors).toBe(0);
});
