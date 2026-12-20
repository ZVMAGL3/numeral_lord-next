import { readFileSync } from "node:fs";
import { coreTerrainCatalog, coreTerrainMod } from "../../packages/core-content/src/index.js";
import { createRoamerSimulation, type GameIntent, type GameState } from "../../packages/game-core/src/index.js";
import { createPointEngine } from "../../apps/web/src/rooms/ai-challenge/rust/engine.js";
import { createTurnQueue } from "../../apps/web/src/rooms/ai-challenge/turn-queue.js";
import { createHexPolicy } from "../../apps/web/src/rooms/ai-challenge/policy.js";
import { encodePosition } from "../../apps/web/src/rooms/ai-challenge/encode-position.js";
import { aiIntentKey } from "../../apps/web/src/rooms/ai-challenge/search.js";

const asset = (path: string) => new Uint8Array(readFileSync(new URL("../../apps/web/src/rooms/ai-challenge/" + path, import.meta.url)));

export function createLabSearch() {
  const engine = createPointEngine(asset("rust/point.wasm"));
  const policy = createHexPolicy(asset("web-policy.bin").buffer);
  const queue = createTurnQueue();
  let previousCode = -2;
  let priorDepth = 0;
  return (state: GameState, legal: readonly GameIntent[], width: number) => {
    const sim = createRoamerSimulation(state, { patterns: coreTerrainMod.spatialPatterns ?? [], rules: coreTerrainMod.rules ?? [] });
    const queued = queue.take(state, coreTerrainCatalog);
    const logits = policy.score(encodePosition(state, legal));
    const rootHints = new Map(legal.map((m,i) => [aiIntentKey(m), logits[i]!]));
    let first = true;
    let elapsed = 0;
    const iterations = new Map<number, { depth: number; score: number; nodes: number; ms: number }>();
    return (ms: number) => {
      const before = performance.now();
      const result = engine(state, sim, { legal, width, rootHints, maxDepth: 24, maxNodes: 20_000_000,
        maxTimeMs: ms, continuation: first ? (queued ? previousCode : -2) : -4 });
      first = false;
      elapsed += performance.now() - before;
      if (!result?.pv.length) throw new Error("当前局面没有可用的点数深搜方案。");
      const { nodes, positions, depth, score, hits, cutoffs, memoryBytes, pv, rescued } = result;
      const describe = (p: typeof pv[number]) => {
        const moves = p.moves.map(m => sim.cells[Math.floor(m / 81)] + " → " + sim.cells[m % 81]);
        const buys = new Map<number, number>();
        for (const i of p.buys) buys.set(i, (buys.get(i) ?? 0) + 1);
        return [...moves, ...Array.from(buys, ([i,n]) => sim.cells[i] + " 加 " + n)].join(" · ") || "结束阶段";
      };
      const done = depth >= 24 || Math.abs(score ?? 0) === 1 || positions >= 129999;
      for (const row of result.iterations) {
        if (!iterations.has(row.depth)) iterations.set(row.depth, { ...row, ms: elapsed - (performance.now() - before) + row.ms });
      }
      const report = { sequence: state.sequence, seat: state.players[state.turn.currentPlayerId]!.seat, width,
        nodes, positions, depth, score, hits, cutoffs, memoryBytes, rescued, done, elapsedMs: Math.round(elapsed),
        line: pv.map(describe), iterations: [...iterations.values()] };
      return { report, play(): GameIntent {
        let intent = queued;
        if (!queued || depth >= priorDepth || score === 1) {
          queue.prepare(state, coreTerrainCatalog, pv[0]!);
          intent = queue.take(state, coreTerrainCatalog);
          priorDepth = depth;
        }
        if (!intent) throw new Error("正式规则未通过候选计划。");
        const m = sim.legal(sim.root).get(sim.key(state, intent));
        previousCode = m?.i === undefined ? -1 : m.i * 81 + (m.j ?? m.i);
        return intent;
      }};
    };
  };
}
