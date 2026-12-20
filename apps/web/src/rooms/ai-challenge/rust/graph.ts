import type { createRoamerSimulation } from "@numeral-lord/game-core";
type Sim = ReturnType<typeof createRoamerSimulation>;
type Api = {
  memory: WebAssembly.Memory;
  io(): number;
  position(): number;
  evaluate(id:number, depth:number, ms:number, limit:number):number;
  estimate(id:number, depth:number, ms:number):number;
  edges(id:number, outer:number, inner:number):number;
  metrics():void;
};
export function createGraph(bytes:Uint8Array<ArrayBuffer>) {
  const wasm = new WebAssembly.Instance(new WebAssembly.Module(bytes), {env:{now:()=>performance.now()}}).exports as unknown as Api;
  const io = () => new Int32Array(wasm.memory.buffer,wasm.io(),8192);
  function position(sim:Sim, keys:string[], side=1, reset=false, root=sim.root) {
    const {t,funds,phase}=root;
    if(sim.cells.length!==81) throw Error("Unsupported map");
    const legal=sim.legal(root);
    const input=io();
    input.set([+(phase==="action"),side,funds[1]!,funds[-1]!,+reset,root.winner,keys.length]);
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
      const m=legal.get(k);
      if(!m)throw Error("Unknown root command");
      input[pos++]=m.i===undefined?-1:m.i*81+(m.j??m.i);
    }
    const id=wasm.position();
    return {id,children:io().slice(0,keys.length)};
  }
  return {position,
    evaluate:(id:number,depth:number,ms:number,limit=0xffffffff)=>wasm.evaluate(id,depth,ms,limit),
    estimate:(id:number,depth:number,ms:number)=>wasm.estimate(id,depth,ms),
    *pages(id:number) {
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
      const [states,edges,solved,hits,cuts,diamonds,cellBytes]=io();
      return {states:states!,edges,solved,hits,cuts,diamonds,cellBytes,bytes:wasm.memory.buffer.byteLength};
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

export function solveRoots(graph:Graph, sim:Sim, keys:string[], deadline:number, limit=120000, horizon=Infinity, side=1) {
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
  const {children}=graph.position(sim,keys,side,graph.metrics().states>=limit,root);
  // Partial results are proofs for individual commands only. A timeout
  // can never turn an unexplored command into a loss or a draw.
  const scores=keys.map(()=>0);
  let complete=0;
  for(let depth=1;depth<=horizon && performance.now()<deadline;depth++){
    for(const [i,key] of keys.entries()){
      if(scores[i]===-1)continue;
      const ms=deadline-performance.now();
      if(ms<=0)return {scores,complete};
      const v=side*graph.evaluate(children[i]!,firstDepth(root,key,depth),ms,limit);
      if(!Number.isFinite(v))return {scores,complete};
      scores[i]=v || 0;
      if(v===1)return {scores,complete};
    }
    complete=depth;
    if(scores.every(v=>v===-1))break;
  }
  return {scores,complete};
}
