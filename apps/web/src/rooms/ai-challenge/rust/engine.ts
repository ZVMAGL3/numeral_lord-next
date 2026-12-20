import type { createRoamerSimulation, GameIntent, GameState } from "@numeral-lord/game-core";
import type { TurnPlan } from "../turn-queue.js";

type Simulation = ReturnType<typeof createRoamerSimulation>;
type Options = {
  legal: readonly GameIntent[];
  maxNodes: number;
  width?: number;
  continuation?: number;
  trace?: boolean;
  shared?: boolean;
  rescue?: boolean;
  progressive?: boolean;
  fast?: boolean;
  maxDepth?: number;
  maxTimeMs: number;
};

export function createPointEngine(bytes: Uint8Array<ArrayBuffer>) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: { now: () => performance.now() } });
  const wasm = instance.exports as unknown as { memory: WebAssembly.Memory; io(): number; trace(): number; search(): number };
  let previous = "";
  const view = () => new Int32Array(wasm.memory.buffer, wasm.io(), 8192);
  return (state: GameState, sim: Simulation, options: Options) => {
    const { t, funds, phase } = sim.root;
    const n = sim.cells.length;
    if (n !== 81 || funds[1]! > 128 || funds[-1]! > 128 || t.a.some(v => Math.abs(v) > 1_000_000)) return;
    const signature = (round: number) => JSON.stringify([state.turn.currentPlayerId, round, state.board, state.settings,
      Object.values(state.cells).map(c => [c.id, c.terrainId])]);
    const reuse = !funds[-1] && !t.counter.some(Boolean) && !t.spent.some(Boolean) && previous === signature(state.turn.round);
    previous = "";
    const allowed = new Set(options.legal.map(m => sim.key(state, m)));
    const roots = [...sim.legal(sim.root)].filter(([key, m]) => allowed.has(key) && m.i !== undefined);
    const order = roots
      .map(([, m]) => m.i! * n + (m.j ?? m.i!));
    const pass = allowed.has(phase === "action" ? "end-action-phase" : "end-reinforcement-phase");
    // Header, then variable-length rows [stack, flags, counter, degree, ...neighbors], then legal roots.
    const input = view();
    input.set([phase === "action" ? (reuse ? 2 : 1) : 0, +pass, funds[1]!, funds[-1]!,
      options.maxNodes, Math.ceil(options.maxTimeMs), order.length, options.width ?? 2, options.maxDepth ?? 12, Number(options.rescue ?? true) | (Number(options.progressive ?? true) << 1) | (Number(options.fast ?? true) << 2) | (Number(!!options.trace) << 3) | (Number(!!options.shared) << 4), options.continuation ?? -3]);
    let pos = 11;
    for (let i = 0; i < n; i++) {
      const adj = sim.adj[i]!;
      input[pos++] = t.a[i]!;
      input[pos++] = t.p[i]! | t.spent[i]! << 1 | +sim.land[i]! << 2 | +sim.sea[i]! << 3 | +sim.base[i]! << 4;
      input[pos++] = t.counter[i]!;
      input[pos++] = adj.length;
      input.set(adj, pos);
      pos += adj.length;
    }
    input.set(order, pos);
    const length = wasm.search();
    const out = view().subarray(0, length);
    if (length <= 15) return;
    const pv: TurnPlan[] = [];
    const iterations = [];
    const data = new DataView(out.buffer, out.byteOffset);
    let offset = 15;
    for (let depth = 2; depth <= out[1]!; depth += 2, offset += 6) {
      iterations.push({ depth, nodes: out[offset]!, positions: out[offset + 1]!, ms: out[offset + 2]! / 1000,
        choice: out[offset + 3]!, score: data.getFloat64(4 * (offset + 4), true) });
    }
    for (let i = offset; i < length;) {
      const winner = out[i++]!, moves = out[i++]!, buys = out[i++]!;
      if (moves < 0 || buys < 0 || !(i + moves + buys <= length)) throw new Error("Invalid Wasm turn");
      pv.push({ winner, moves: Array.from(out.subarray(i, i + moves)), buys: Array.from(out.subarray(i + moves, i + moves + buys)) });
      i += moves + buys;
    }
    previous = signature(state.turn.round + 1);
    const work: { outcome: string; nodes: number; depth: number; value: number; moves: number[]; buys: number[] }[] = [];
    let graph;
    if (options.trace) {
      const address = wasm.trace();
      const view = new DataView(out.buffer, address);
      const words = new Int32Array(out.buffer, address, view.getInt32(0, true));
      graph = { unique: words[1]!, generation: words[2]!, stepHits: words[3]!, stateHits: words[4]!, sharedHits: words[5]!, retained: words[6]!, actionJoins: words[7]!, actionStates: words[8]! };
      for (let i = 9; i < words.length;) {
        const nodes = words[i]!, depth = words[i+1]!, value = view.getFloat64((i+2)*4, true);
        const m = words[i+4]!, n = words[i+5]!;
        i += 6;
        const start = i + m + n;
        let end = start + 5;
        while (end < words.length && words[end] !== -1) end += 2;
        const outcome = words.subarray(start,end).join(",");
        work.push({ outcome, nodes, depth, value, moves: Array.from(words.subarray(i,i+m)), buys: Array.from(words.subarray(i+m,start)) });
        i = end + 1;
      }
    }
    return { graph, work, settled: !!out[14], added: out[10]!, boundHits: out[11]!, firsts: out[12]!, plans: out[13]!, legalCount: allowed.size,
      rescued: !!out[9], iterations, memoryBytes: out.buffer.byteLength, nodes: out[0]!, depth: out[1]!, positions: out[2]!, hits: out[3]!, cutoffs: out[4]!, reused: out[5]!,
      merged: out[6]!, score: out[1] ? new DataView(out.buffer, out.byteOffset).getFloat64(28, true) : undefined, pv };
  };
}
