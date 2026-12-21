import type { createRoamerSimulation } from "@numeral-lord/game-core";
type Sim = ReturnType<typeof createRoamerSimulation>;
type Api = {
  memory: WebAssembly.Memory;
  io(): number;
  position(): number;
  evaluate(id:number, depth:number, ms:number, limit:number):number;
  estimate(id:number, depth:number, ms:number, limit:number):number;
  edges(id:number, outer:number, inner:number):number;
  commands(id:number, generate:number):number;
  cached_estimate(id:number, depth:number):number;
  metrics():void;
};
export function createGraph(bytes:Uint8Array<ArrayBuffer>, atomic=false) {
  const wasm = new WebAssembly.Instance(new WebAssembly.Module(bytes), {env:{now:()=>performance.now()}}).exports as unknown as Api;
  const io = () => new Int32Array(wasm.memory.buffer,wasm.io(),8192);
  function position(sim:Sim, keys:string[], side=1, reset=false, root=sim.root) {
    const {t,funds,phase}=root;
    if(sim.cells.length!==81) throw Error("Unsupported map");
    const legal=keys.length ? sim.legal(root) : undefined;
    const input=io();
    input.set([+(phase==="action"),side,funds[1]!,funds[-1]!,+reset,root.winner,keys.length,+atomic]);
    let pos=11;
    for(let i=0;i<81;i++){
      const adj=sim.adj[i]!;
      input[pos++]=t.a[i]!;
      input[pos++]=t.p[i]! | t.spent[i]! << 1 | +sim.land[i]! << 2 | +sim.sea[i]! << 3 | +sim.base[i]! << 4;
      input[pos++]=t.counter[i]!;
      input[pos++]=adj.length;
      input.set(adj,pos);
      pos+=adj.length;
    }
    for(const k of keys){
      const m=legal?.get(k);
      if(!m)throw Error("Unknown root command");
      input[pos++]=m.i===undefined?-1:m.i*81+(m.j??m.i);
    }
    const id=wasm.position();
    return {id,children:io().slice(0,keys.length)};
  }
  return {position,
    evaluate:(id:number,depth:number,ms:number,limit=0xffffffff)=>wasm.evaluate(id,depth,ms,limit),
    estimate:(id:number,depth:number,ms:number,limit=0xffffffff)=>wasm.estimate(id,depth,ms,limit),
    commands(id:number, generate=false) {
      if(!atomic) throw Error("Single-command graph required");
      const len=wasm.commands(id,+generate);
      return io().slice(0,len);
    },
    cached(id:number, depth:number) {
      if(!atomic) throw Error("Single-command graph required");
      return wasm.cached_estimate(id,depth);
    },
    *pages(id:number) {
      if(atomic) throw Error("Use commands for a single-command graph");
      let outer=0, inner=0;
      for (;;) {
        const len=wasm.edges(id,outer,inner);
        const view=io();
        outer=view[512]!;
        inner=view[513]!;
        if(len) yield view.slice(0,len*2);
        if(len<256) return;
      }
    },
    metrics(){
      wasm.metrics();
      const [states,edges,solved,hits,cuts,diamonds,cellBytes,boundHits,ordered,grouped,streamed,symbolic,reused,sectors,frozen,localHits,families,deferred,four,narrowed,matrices,sharedSteps,adaptive,covered,mixed,strikes]=io();
      return {states:states!,edges,solved,hits,cuts,diamonds,cellBytes,boundHits,ordered,grouped,streamed,symbolic,reused,sectors,frozen,localHits,families,deferred,four,narrowed,matrices,sharedSteps,adaptive,covered,mixed,strikes,bytes:wasm.memory.buffer.byteLength};
    }
  };
}


export type Graph = ReturnType<typeof createGraph>;
export async function loadGraph(url:string) {
  const bytes = url.startsWith("data:")
    ? Uint8Array.from(atob(url.split(",")[1]!), c => c.charCodeAt(0))
    : new Uint8Array(await (await fetch(url)).arrayBuffer());
  return createGraph(bytes);
}

// Only a purchase spending the last point, or ending reinforcement,
// changes side on the first edge. Every deeper edge is handled in Rust.
export function firstDepth(root:Sim["root"], key:string, depth:number) {
  return depth - Number(root.phase === "reinforcement" &&
    (root.funds[root.side] === 1 || key === "end-reinforcement-phase"));
}

export function solveRoots(graph:Graph, sim:Sim, keys:string[], deadline:number, limit=0xffffffff, horizon=Infinity, side=1, onDepth?:(depth:number)=>void) {
  const {funds,t}=sim.root;
  if (funds[1]! > 1e6 || funds[-1]! > 1e6 || t.a.some(v=>Math.abs(v)>1e6)) return;
  const legal=sim.legal(sim.root);
  if (!keys.length || keys.some(k=>!legal.has(k))) return;
  // Simulation signs are relative to the actor. Keep graph signs fixed
  // across real handoffs, just as they are in generated continuations.
  const root = side === 1 ? sim.root : {
    ...sim.root, side, funds: { 1: funds[-1]!, [-1]: funds[1]! },
    t: { ...t, a: t.a.map(v => -v) }
  };
  const {children}=graph.position(sim,keys,side,false,root);
  // Partial results are proofs for individual commands only. A timeout
  // can never turn an unexplored command into a loss or a draw.
  const scores=keys.map(()=>0);
  let complete=0;
  let estimates=keys.map(()=>0);
  let estimateDepth=0;
  const result=()=>({scores,complete,estimates,estimateDepth});
  for(let depth=1;depth<=horizon && performance.now()<deadline;depth++){
    // Mapping every interior material value to zero and fixing +/-1
    // commutes with min and max. One full-window search gives both
    // the proof and the tie-break value for each root.
    const layer=scores.slice();
    const order=keys.map((_,i)=>i).sort((a,b)=>estimates[b]!-estimates[a]!);
    for(const i of order){
      if(scores[i]===-1)continue;
      const ms=deadline-performance.now();
      if(ms<=0)return result();
      const v=side*graph.estimate(children[i]!,firstDepth(root,keys[i]!,depth),ms,limit);
      if(!Number.isFinite(v))return result();
      layer[i]=v || 0;
      if(Math.abs(v)===1)scores[i]=v;
      if(v===1)return result();
    }
    complete=depth;
    if(scores.every(v=>v===-1))break;
    estimates=layer;
    estimateDepth=depth;
    onDepth?.(depth);
  }
  return result();
}
