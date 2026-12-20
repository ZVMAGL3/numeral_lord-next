import { readFile } from "node:fs/promises";
import { coreMatchConditionCatalog, coreTerrainCatalog, coreUnitCatalog, createMatchFromMapDefinition, createMatchFromMapCode } from "@numeral-lord/core-content";
import { applyIntent, getLegalIntents, toCellId } from "@numeral-lord/game-core";
import { expect, it, vi } from "vitest";
import { aiChallengeMap } from "../ai-match";
import { chooseAiIntent } from "./tree/choose.js";
import { createTurnQueue } from "./turn-queue";
import { chooseChallengeMove } from "./choose-move";

vi.mock("./rust/point.wasm?url&inline", async () => {
  const bytes = await readFile(new URL("./rust/point.wasm", import.meta.url));
  return { default: "data:application/wasm;base64," + bytes.toString("base64") };
});

it("plays both seats and both phases with the bundled Hunxiao policy", async () => {
  const bytes = await readFile(new URL("./web-policy.bin", import.meta.url));
  const fetchWeights = vi.fn(async () => new Response(new Uint8Array(bytes)));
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
    expect(fetchWeights).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
}, 20_000);

it("uses the generic engine outside the standard rules", async () => {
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
