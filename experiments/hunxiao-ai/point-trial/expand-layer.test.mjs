// Run with node --test experiments/hunxiao-ai/point-trial/expand-layer.test.mjs
// Bundle the actual worker from tracked sources; no local training HTML needed.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
const root=fileURLToPath(new URL("../../../",import.meta.url));
const require=createRequire(realpathSync(root+"apps/server/node_modules/tsx/package.json"));
const {build}=require("esbuild");
const {outputFiles}=await build({
  stdin:{contents:`
    import "./point-worker.ts";
    import {applyIntent, getLegalIntents,createRoamerSimulation} from "@numeral-lord/game-core";
    import {coreTerrainCatalog as terrain,coreUnitCatalog as units,coreTerrainMod as mod,coreMatchConditionCatalog as conditions,createMatchFromMapDefinition as create} from "@numeral-lord/core-content";
    self.api={create, legal:s=>getLegalIntents(s,terrain,units),
      apply:(s,m)=>applyIntent(s,m,"test",terrain,units,conditions),
      sim:s=>createRoamerSimulation(s,{patterns:mod.spatialPatterns,rules:mod.rules})};`,
    resolveDir:fileURLToPath(new URL(".",import.meta.url))},
  bundle:true,write:false,platform:"browser",target:"es2022",format:"iife",
  tsconfig:root+"experiments/hunxiao-ai/tsconfig.json",
  loader:{".wasm":"dataurl",".bin":"dataurl"},
  nodePaths:[root+"apps/web/node_modules"]
});
function harness(memoryLimit){
  let result,epoch=0;
  const self={postMessage:r=>{result=r}};
  // Use an isolated worker global and a deliberately small budget for
  // checkpoint tests. No production entry point accepts test messages.
  const source=outputFiles[0].text;
  const limited=memoryLimit ? source.replace(/budget = 512 \* 1024 \* 1024/, "budget = "+memoryLimit) : source;
  if(memoryLimit)assert.notEqual(source,limited,"missing budget declaration");
  new Function("self",limited)(self);
  const {api}=self;
  const send=async data=>{
    result=null;
    await self.onmessage({data});
    assert.ok(result);
    assert.ifError(result.error);
    return result;
  };
  const open=(state,key,paused=true,cleared=false)=>send({mode:"analysis",epoch:++epoch,key,state,paused,cleared});
  const more=(resume=false)=>send({more:true,epoch,resume});
  async function finish(depth){
    for(let i=0;i<200 && result.depth<depth&&!result.solved;i++)await more();
    assert.ok(result.solved||result.depth===depth);
    return result;
  }
  function play(state,select){
    const move=api.legal(state).find(select);
    assert.ok(move);
    const result=api.apply(state,move);
    assert.ok(result.accepted);
    return result.state;
  }
  return {...api,play,open,more,finish};
}
function small(h) {
  return h.create({version:1,id:"diamonds",name:"Diamonds",columns:9,
    terrain:"S"+"M".repeat(7)+"S"+"M".repeat(71)+"S",
    terrainLegend:{S:"core/stronghold",M:"core/plain"},requiredTerrainModIds:[],
    players:2,teams:[1,2],soldiers:[[0,1,2],[8,1,2],[80,2,1]],
    matchConditionIds:["core/lose-all-survival-anchors","core/last-team-standing"]});
}
const to=cell=>m=>m.destinationId===cell;
const stop=m=>m.type==="end-action-phase";
const pass=m=>m.type==="end-reinforcement-phase";
const buy=i=>m=>m.type==="reinforce-unit"&&m.unitId.endsWith("-"+i);
const metrics=r=>[r.metrics.states,r.metrics.edges,r.metrics.solved];
const find=(s,predicate)=>s.rows.find(r=>predicate(r.move));

// Independent oracle: expand each legal instruction without macros, compare
// physical state sets including intermediate purchases, flags and balances.
function oracle(h,state,depth) {
  const sim=h.sim(state);
  const identity=x=>[x.side,x.phase,x.winner,x.funds[1],x.funds[-1],
    ...x.t.a,...x.t.p,...x.t.spent,...x.t.counter].join(",");
  const union=new Set(),boundary=new Set();
  const rows=h.legal(state).map(move=>{
    const nodes=new Set(),ends=new Set(),cache=new Map();
    function walk(x,left,changed){
      const id=identity(x);
      nodes.add(id);
      if(changed||x.winner){ends.add(id);union.add(id)}
      if(!left||x.winner){
        boundary.add(id);
        const a=Array.from(x.t.a);
        return x.winner||a.reduce((n,v)=>n+v,0)/Math.max(1,a.reduce((n,v)=>n+Math.abs(v),0));
      }
      const key=id+"@"+left;
      if(cache.has(key))return cache.get(key);
      let score=-x.side;
      for(const edge of sim.legal(x).values()){
        const y=sim.step(x,edge),flip=x.side!==y.side;
        const v=walk(y,left-Number(flip),flip);
        score=x.side===1?Math.max(score,v):Math.min(score,v);
      }
      cache.set(key,score);
      return score;
    }
    const child=sim.step(sim.root,sim.legal(sim.root).get(sim.key(state,move)));
    const flip=child.side!==sim.root.side;
    const v=walk(child,depth-Number(flip),flip);
    const ratio=Math.sqrt((1+Math.sqrt(5))/2);
    const a=(1+v)*(depth%2?1/ratio:ratio);
    return {move,nodes:nodes.size,branchCount:ends.size,score:a/(a+1-v)};
  });
  return {rows,unique:union.size,layerUnique:boundary.size};
}
function compare(actual,expected) {
  assert.equal(actual.unique,expected.unique);
  assert.equal(actual.layerUnique,expected.layerUnique);
  assert.equal(actual.rows.length,expected.rows.length);
  for(const row of actual.rows){
    const ref=expected.rows.find(r=>JSON.stringify(r.move)===JSON.stringify(row.move));
    assert.ok(ref,JSON.stringify(row.move));
    assert.deepEqual(row.move,ref.move);
    assert.equal(row.nodes,ref.nodes);
    assert.equal(row.branchCount,ref.branchCount);
    assert.ok(Math.abs(row.score-ref.score)<1e-10,JSON.stringify({row,ref}));
  }
}

test("G8 to G7: paused child inherits the complete graph, updates ancestors, and survives undo",async()=>{
  const h=harness();
  const map=JSON.parse(readFileSync(root+"apps/web/src/rooms/ai-challenge-map.json","utf8"));
  map.soldiers=[[1,1,1],[10,1,1],[11,1,2],[18,1,1],[49,1,1],[50,1,2],[57,1,3],
    [30,2,1],[51,2,1],[69,2,3],[70,2,1],[79,2,3]];
  const state=h.create(map);
  state.turn.currentPlayerId="player-2";
  state.turn.round=2;
  state.players["player-1"].reinforcementPoints=0;
  state.players["player-2"].reinforcementPoints=4;
  await h.open(state,"root");
  const parent=await h.finish(1);
  const select=m=>m.unitId==="seat-2-cell-69"&&to("6,6")(m);
  const branch=find(parent,select);
  assert.equal(branch.branchCount,13151);
  assert.equal(branch.nodes,18647);
  const next=h.play(state,select);
  const child=await h.open(next,"child");
  assert.deepEqual(metrics(child),metrics(parent));
  assert.equal(child.depth,1);
  assert.equal(child.rows.length,10);
  assert.equal(child.unique,branch.branchCount);
  assert.equal(Math.max(...child.rows.map(r=>r.score)),branch.score);
  compare(child,oracle(h,next,1));
  const update=await h.more();
  const changed=update.changed.find(s=>s.key==="root");
  assert.ok(find(changed,select).nodes>branch.nodes);
  assert.ok(find(changed,select).nodes>=Math.max(...update.rows.map(r=>r.nodes)));
  const undo=await h.open(state,"root");
  assert.deepEqual(undo.rows,changed.rows);
  assert.deepEqual(metrics(undo),metrics(update));
  const reenter=await h.open(next,"child");
  assert.deepEqual(reenter.rows,update.rows);
  assert.deepEqual(metrics(reenter),metrics(update));
});

test("independent two-turn oracle and both move orders reuse all IDs, edges and values",async()=>{
  const h=harness(),s=small(h);
  await h.open(s,"root");
  const full=await h.finish(2);
  assert.equal(full.layerUnique,292);
  compare(full,oracle(h,s,2));
  const a=h.play(s,to("1,0")),b=h.play(s,to("7,0"));
  const ab=h.play(a,to("7,0")),ba=h.play(b,to("1,0"));
  for(const [name,x] of Object.entries({a,b,ab,ba})){
    const got=await h.open(x,name);
    assert.deepEqual(metrics(got),metrics(full));
    assert.equal(got.depth,2);
    compare(got,oracle(h,x,2));
  }
  const after=await h.more();
  for(const key of ["a","b","ab","root"])assert.ok(after.changed.some(c=>c.key===key),key);
  const counters=rows=>rows.map(({move,...counters})=>counters);
  const alias=after.changed.find(c=>c.key==="ab");
  assert.deepEqual(counters(after.rows),counters(alias.rows));
  for(const [i,row] of after.rows.entries()){
    assert.equal(ba.units[row.move.unitId]?.cellId,ab.units[alias.rows[i].move.unitId]?.cellId);
  }
});

test("purchase permutations, saving, automatic handoff and the opposite seat reuse cached results",async()=>{
  const h=harness(),s=h.play(small(h),stop);
  s.players[s.turn.currentPlayerId].reinforcementPoints=3;
  await h.open(s,"p");
  const full=await h.finish(2);
  compare(full,oracle(h,s,2));
  const a=h.play(s,buy(0)),b=h.play(s,buy(8)),ab=h.play(a,buy(8)),ba=h.play(b,buy(0));
  for(const [name,x] of Object.entries({a,b,ab,ba,spend:h.play(ab,buy(0)),save:h.play(ab,pass)})){
    const got=await h.open(x,name);
    assert.deepEqual(metrics(got),metrics(full));
    const depth=x.turn.currentPlayerId===s.turn.currentPlayerId?2:1;
    assert.equal(got.depth,depth);
    compare(got,oracle(h,x,depth));
  }
});

test("three maps keep independent, non-evicted graphs",async()=>{
  const h=harness(),s=small(h);
  await h.open(s,"original");
  const before=await h.finish(1);
  for(const i of [2,3,4]){
    const map=JSON.parse(readFileSync(root+"apps/web/src/rooms/ai-challenge-map.json","utf8"));
    map.terrain=map.terrain.slice(0,i)+"B"+map.terrain.slice(i+1);
    await h.open(h.create(map),"map"+i);
  }
  const after=await h.open(s,"back");
  assert.deepEqual(after.rows,before.rows);
  assert.deepEqual(metrics(after),metrics(before));
});

test("early terminal branches never suppress other legal replies",async()=>{
  const h=harness();
  const state=h.create({version:1,id:"terminal",name:"terminal",columns:9,
    terrain:"SS"+"M".repeat(79),terrainLegend:{S:"core/stronghold",M:"core/plain"},
    requiredTerrainModIds:[],players:2,teams:[1,2],soldiers:[[0,1,3],[1,2,1]],
    matchConditionIds:["core/lose-all-survival-anchors","core/last-team-standing"]});
  await h.open(state,"terminal");
  const full=await h.finish(2);
  compare(full,oracle(h,state,2));
  const win=find(full,m=>m.type==="attack-unit");
  assert.equal(win.score,1);
  assert.equal(win.branchCount,1);
  assert.ok(full.rows.every(r=>r.branchCount>0));
});

test("a memory checkpoint keeps all progress and resumes on the same graph",async()=>{
  const h=harness(2*1024*1024);
  const s=small(h);
  await h.open(s,"limited");
  const first=await h.finish(2);
  let data=first;
  for(let i=0;i<40&&!data.limited;i++)data=await h.more();
  assert.equal(data.limited,true);
  assert.ok(data.unique>=first.unique);
  const paused=await h.more();
  assert.deepEqual(metrics(paused),metrics(data));
  assert.deepEqual(paused.rows,data.rows);
  const resumed=await h.more(true);
  assert.ok(resumed.budget>data.budget);
  assert.ok(resumed.metrics.edges>data.metrics.edges||resumed.metrics.solved>data.metrics.solved);
  assert.ok(resumed.unique>=data.unique);
});

test("a child first opened midway exposes every known descendant without generating a second graph",async()=>{
  const h=harness(),state=small(h);
  await h.open(state,"start");
  await h.finish(2);
  const partial=await h.more();
  const branch=find(partial,to("1,0"));
  const x=h.play(state,to("1,0"));
  const child=await h.open(x,"partial");
  assert.deepEqual(metrics(child),metrics(partial));
  assert.equal(child.unique,branch.branchCount);
  assert.ok(child.rows.every(row=>row.nodes>0&&row.score!=null));
  for(let i=0;i<8;i++){
    const root=await h.open(state,"start");
    const repeat=await h.open(x,"partial");
    assert.deepEqual(metrics(root),metrics(partial));
    assert.deepEqual(repeat.rows,child.rows);
  }
});

test("the unplayed reverse order gets updates as soon as the shared descendant is explored",async()=>{
  const h=harness(),s=small(h);
  const root=await h.open(s,"start");
  const a=h.play(s,to("1,0"));
  await h.open(a,"left");
  const ab=h.play(a,to("7,0"));
  await h.open(ab,"both");
  const applied=await h.more();
  const updated=applied.changed.find(c=>c.key==="start");
  for(const select of [to("1,0"),to("7,0")]){
    assert.ok(find(updated,select).nodes>find(root,select).nodes);
    assert.ok(find(updated,select).branchCount>=applied.unique);
  }
  const b=await h.open(h.play(s,to("7,0")),"right");
  assert.equal(find(b,to("1,0")).branchCount,applied.unique);
  assert.equal(find(b,to("1,0")).scoreDepth,applied.depth);
});

test("a freshly cleared worker waits for resume and does not precompute a root",async()=>{
  const h=harness(),s=small(h);
  const cleared=await h.open(s,"clear",true,true);
  assert.ok(cleared.rows.every(r=>r.nodes===0&&r.score===null));
  assert.equal(cleared.metrics,undefined);
  const first=await h.more(true);
  assert.equal(first.layerUnique,146);
});

test("four consecutive handoff horizons match the macro graph and survive repeated visits",async()=>{
  const h=harness(),s=small(h);
  await h.open(s,"deep");
  for(const [i,count] of [146,292,156788,705546].entries()){
    const full=await h.finish(i+1);
    assert.equal(full.layerUnique,count);
    assert.equal(full.depth,i+1);
    const child=await h.open(h.play(s,to("1,0")),"deep-child");
    assert.equal(child.depth,i+1);
    assert.equal(child.unique,find(full,to("1,0")).branchCount);
    assert.deepEqual(metrics(child),metrics(full));
    const undo=await h.open(s,"deep");
    assert.deepEqual(undo.rows,full.rows);
    assert.deepEqual(metrics(undo),metrics(full));
  }
});
