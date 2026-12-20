import assert from "node:assert/strict";
import { applyIntent, getLegalIntents, getPoweredUnitIds, createRoamerSimulation } from "../../packages/game-core/src/index.ts";
import { coreTerrainCatalog as terrains, coreUnitCatalog as units, coreMatchConditionCatalog as conditions,
  createMatchFromMapDefinition, coreTerrainMod } from "../../packages/core-content/src/index.ts";
import { economy, factorPhase, sandwich, prove, orbitGame, certifyMove } from "./polynomial.mjs";
import { reserveResponse } from "./reserve-response.mjs";
import { PositionSpace } from "./kernel-position.ts";

const rules = {patterns:coreTerrainMod.spatialPatterns,rules:coreTerrainMod.rules};
function make(terrain,columns,soldiers) {
  return createMatchFromMapDefinition({version:1,id:"poly-analysis",name:"Analysis",columns,
    terrain,terrainLegend:{M:"core/plain",S:"core/stronghold",O:"core/ocean",P:"core/mountain"},
    players:2,teams:[1,2],requiredTerrainModIds:[],soldiers,
    matchConditionIds:["core/lose-all-survival-anchors","core/last-team-standing"]});
}

const limit=Number.MAX_SAFE_INTEGER;
let nativeEdges=0;
function oracle(s,sim,left,actionOnly,alpha=-Infinity,beta=Infinity) {
  const players=Object.values(s.players);
  if (s.result) return players.find(p=>sim.sign(p.id)===1).teamId===s.result.winningTeamIds[0] ? limit : -limit;
  const lit=getPoweredUnitIds(s,terrains);
  const value=players.reduce((v,p)=>v+sim.sign(p.id)*p.reinforcementPoints,0)+
    Object.values(s.units).reduce((v,u)=>v+sim.sign(u.ownerId)*(u.strength+Number(lit.has(u.id))),0);
  if (!left || actionOnly && s.turn.phase!=="action") return value;
  const maximize=sim.sign(s.turn.currentPlayerId)===1;
  let best=actionOnly ? value : maximize ? -Infinity : Infinity;
  for (const a of getLegalIntents(s,terrains,units)) {
    if (actionOnly && !["move-unit","attack-unit"].includes(a.type)) continue;
    const r=applyIntent(s,a,"oracle-"+left,terrains,units,conditions);
    assert.ok(r.accepted);
    nativeEdges++;
    const v=oracle(r.state,sim,left-1,actionOnly,alpha,beta);
    best=maximize ? Math.max(best,v) : Math.min(best,v);
    if (process.argv.includes("--native10") || process.argv.includes("--verify-move")) {
      if (maximize) alpha=Math.max(alpha,best);
      else beta=Math.min(beta,best);
      if (alpha>=beta) break;
    }
  }
  return best;
}
function replay(s,sim,path) {
  for (const [i,key] of path.entries()) {
    const a=getLegalIntents(s,terrains,units).find(m=>sim.key(s,m)===key);
    assert.ok(a,key);
    const r=applyIntent(s,a,"replay-"+i,terrains,units,conditions);
    assert.ok(r.accepted);
    s=r.state;
  }
  return oracle(s,sim,0,false);
}

if (process.argv.includes("--native10")) {
  const s=new PositionSpace().initial;
  const sim=createRoamerSimulation(s,rules);
  for (const [alpha,beta] of [[1,2],[2,3]]) {
    nativeEdges=0;
    const v=oracle(s,sim,10,false,alpha,beta);
    console.log({alpha,beta,v,nativeEdges});
    assert.equal(v,2);
  }
  process.exit(0);
}

let seed=74101;
function random(n) {
  seed=(Math.imul(1664525,seed)+1013904223)>>>0;
  return Math.floor(seed*n/2**32);
}
if (process.argv.includes("--response")) {
  let vectors=0,calls=0,multi=0,terminal=0,unused=0,changed=0,combos=0;
  const focus=process.argv.includes("--focus");
  const step=(s,a)=>{
    const r=applyIntent(s,a,"vector-"+s.sequence,terrains,units,conditions);
    assert.ok(r.accepted);
    return r.state;
  };
  function response(y,sim,target) {
    let value=oracle(y,sim,0,false);
    if (y.result || y.turn.phase!=="action") return value;
    for (const a of getLegalIntents(y,terrains,units)) {
      if (a.type==="move-unit" && !target) {
        nativeEdges++;
        value=Math.min(value,oracle(step(y,a),sim,0,false));
      }
      if (a.type!=="attack-unit" || (target && a.targetId!==target)) continue;
      nativeEdges++;
      value=Math.min(value,response(step(y,a),sim,a.targetId));
    }
    return value;
  }
  if (focus) {
    const ring=make("SSPSSSSSP",3,[[4,1,11],...[0,1,3,5,6,7].map(i=>[i,2,3])]);
    const s={...ring,turn:{...ring.turn,phase:"reinforcement"}};
    const sim=createRoamerSimulation(s,rules);
    const r=reserveResponse(sim,sim.root,true);
    const options=getLegalIntents(s,terrains,units).map(a=>response(step(s,a),sim));
    assert.equal(r.value,Math.max(...options));
    assert.equal(r.replies,6);
    assert.equal(r.line.length,6);
    assert.equal(r.loggedCells,2*r.calls);
    assert.ok(r.boards<=4);
    console.log("six sources",r);
    nativeEdges=0;
  }
  for (let trial=0;trial<240;trial++) {
    const soldiers=[[0,1,1+random(3)],[5,2,1+random(5)]];
    let terrain="S";
    for (let i=1;i<5;i++) {
      terrain+="MMSOP"[random(5)];
      if (terrain[i]!=="P" && random(4)) soldiers.push([i,1+random(2),1+random(5)]);
    }
    let s=make(terrain+"S",3,soldiers);
    const actor=Object.keys(s.players)[trial%2];
    const budget=trial%5;
    s={...s,turn:{...s.turn,currentPlayerId:actor,phase:"reinforcement"},
      players:{...s.players,[actor]:{...s.players[actor],reinforcementPoints:budget}}};
    const sim=createRoamerSimulation(s,rules);
    const r=reserveResponse(sim,sim.root,focus);
    if (focus) changed+=Number(r.value!==reserveResponse(sim,sim.root).value);
    combos+=Number(r.line.length>1);
    calls+=r.calls;
    multi+=Number(r.targets>=2);
    terminal+=Number(Math.abs(r.value)===limit);
    unused+=Number(r.cost<budget);
    let best=-Infinity,minimum=Infinity;
    function walk(y,low,cost) {
      if (y.turn.currentPlayerId!==actor) {
        vectors++;
        const v=focus?response(y,sim):oracle(y,sim,1,true);
        if (v>best || (v===best && cost<minimum)) {best=v;minimum=cost;}
        return;
      }
      for (const a of getLegalIntents(y,terrains,units)) {
        if (a.type==="end-reinforcement-phase") walk(step(y,a),low,cost);
        else {
          const i=sim.cells.indexOf(y.units[a.unitId].cellId);
          if (i>=low) walk(step(y,a),i,cost+1);
        }
      }
    }
    walk(s,0,0);
    assert.deepEqual([r.value,r.cost],[best,minimum]);
    const line=r.vector.flatMap(([i,k])=>Array(k).fill("reinforce-unit|"+sim.cells[i]+"|"));
    if (r.cost<budget || !budget) line.push("end-reinforcement-phase");
    line.push(...r.line);
    assert.equal(replay(s,sim,line),best);
  }
  assert.equal(vectors,1625);
  assert.equal(changed,focus?23:0);
  console.log({vectors,calls,multi,terminal,unused,nativeEdges,changed,combos});
  for (const m of [4,8,16,24]) {
    const soldiers=Array.from({length:m},(_,i)=>[[i,1,1],[i+m,2,4]]).flat();
    const s=make("S".repeat(2*m),m,soldiers);
    const sim=createRoamerSimulation(s,rules);
    for (const budget of [m,1000000000]) {
      const x={...sim.root,phase:"reinforcement",funds:{...sim.root.funds,1:budget}};
      const r=reserveResponse(sim,x,focus);
      let count=1n;
      for (let i=1;i<=m;i++) count=count*BigInt(budget+i)/BigInt(i);
      assert.equal(r.cost,budget===m?0:3*m);
      console.log({m,budget,digits:String(count).length,calls:r.calls,cost:r.cost});
    }
  }
  process.exit(0);
}
const refine=process.argv.includes("--refine");
const fourteen=process.argv.includes("--fourteen");
const deep=process.argv.includes("--deep");
function openingCertificate(sim,k) {
  const scale=fourteen?8:deep?6:1;
  return certifyMove(sim,sim.root,k,scale*sim.cells.length**2*k,process.argv.includes("--ordered"),refine);
}
if (process.argv.includes("--verify-move")) {
  const s=new PositionSpace().initial,sim=createRoamerSimulation(s,rules);
  for (const k of (fourteen?[14]:deep?[12]:[4,6,8,10])) {
    const r=openingCertificate(sim,k);
    assert.ok(r.certified);
    const chosen=r.alternatives.find(a=>a.key===r.key);
    const cut=chosen.lower;
    if (refine) assert.equal(chosen.upper,cut);
    nativeEdges=0;
    for (const a of getLegalIntents(s,terrains,units)) {
      const selected=sim.key(s,a)===r.key;
      const y=applyIntent(s,a,"check",terrains,units,conditions);
      assert.ok(y.accepted);
      const t=selected || r.strict ? cut : cut+1;
      const v=oracle(y.state,sim,k-1,false,t-1,t);
      assert.ok(selected ? v>=t : v<t);
      if (selected && (k===12 || refine)) assert.ok(oracle(y.state,sim,k-1,false,cut,cut+1)<=cut);
    }
    console.log({k,cut,key:r.key,nativeEdges});
  }
  process.exit(0);
}
if (process.argv.includes("--move")) {
  const s=new PositionSpace().initial,sim=createRoamerSimulation(s,rules);
  for (const k of (fourteen?[14]:deep?[12]:[4,6,8,10,12,14])) {
    const r=openingCertificate(sim,k);
    console.log(JSON.stringify({k,...r},(_,v)=>v===Infinity?"unbounded":v));
  }
  process.exit(0);
}
const stats={};
let checks=0, certified=0, uncertainValue=0;
const summary={},direct={},orderedStats={};
let sample;
function verifyBounds(s,sim,x,k) {
  if (x.phase==="finished" || !k) return;
  const scores=new Map();
  for (const m of getLegalIntents(s,terrains,units)) {
    const r=applyIntent(s,m,"root",terrains,units,conditions);
    assert.ok(r.accepted);
    scores.set(sim.key(s,m),oracle(r.state,sim,k-1,false));
  }
  const value=(x.side===1 ? Math.max : Math.min)(...scores.values());
  for (const w of [1,4,16]) {
    const plan=sandwich(sim,x,k,w);
    const baseline=sandwich(sim,x,k,w,false);
    assert.equal(plan.edges,baseline.edges);
    assert.ok(plan.lower>=baseline.lower && plan.upper<=baseline.upper);
    assert.equal(plan.alternatives.length,scores.size);
    for (const a of plan.alternatives) {
      const truth=scores.get(a.key);
      assert.ok(a.lower<=truth && truth<=a.upper,JSON.stringify({a,truth,k}));
    }
    assert.ok(x.side*(value-scores.get(plan.path[0]))<=plan.regret);
    const result=certifyMove(sim,x,k,plan.edges);
    const compressed=certifyMove(sim,x,k,plan.edges,true);
    const refined=certifyMove(sim,x,k,plan.edges,true,true);
    assert.ok(refined.edges<=plan.edges);
    assert.equal(refined.key,compressed.key);
    assert.equal(refined.certified,compressed.certified);
    for (const a of refined.alternatives) {
      const v=scores.get(a.key);
      assert.ok(a.lower<=v && v<=a.upper);
    }
    assert.ok(compressed.edges<=plan.edges);
    assert.equal(compressed.alternatives.length,scores.size);
    for (const a of compressed.alternatives) {
      const v=scores.get(a.key);
      assert.ok(a.lower<=v && v<=a.upper,JSON.stringify({k,a,v}));
    }
    assert.ok(x.side*(value-scores.get(compressed.key))<=compressed.regret);
    if (scores.size>1) {
      const d=orderedStats[w]??={edges:0,certified:0,gained:0,lost:0,skipped:0,tails:0};
      d.edges+=compressed.edges;
      d.certified+=Number(compressed.certified);
      d.gained+=Number(compressed.certified && !result.certified);
      d.lost+=Number(!compressed.certified && result.certified);
      d.skipped+=compressed.skipped;
      d.tails+=compressed.tails;
    }
    assert.ok(result.edges<=plan.edges);
    assert.equal(result.alternatives.length,scores.size);
    for (const a of result.alternatives) {
      const v=scores.get(a.key);
      assert.ok(a.lower<=v && v<=a.upper);
    }
    assert.ok(x.side*(value-scores.get(result.key))<=result.regret);
    if (result.strict) assert.equal([...scores.values()].filter(v=>v===value).length,1);
    if (scores.size>1) {
      const d=direct[w]??={edges:0,budget:0,certified:0,strict:0,gained:0,lost:0};
      d.edges+=result.edges;
      d.budget+=plan.edges;
      d.certified+=Number(result.certified);
      d.strict+=Number(result.strict);
      d.gained+=Number(result.certified && !!plan.regret);
      d.lost+=Number(!result.certified && !plan.regret);
      const t=summary[w]??={cases:0,exact:0,optimal:0,oldOptimal:0,unresolved:0,strict:0};
      t.cases++;
      t.exact+=Number(plan.exact);
      t.oldOptimal+=Number(!baseline.regret);
      t.optimal+=Number(!plan.regret);
      t.unresolved+=Number(!plan.regret && !plan.exact);
      const chosen=plan.alternatives.find(a=>a.key===plan.path[0]);
      const isolated=plan.alternatives.every(a=>a===chosen || (x.side===1 ? a.upper<chosen.lower : a.lower>chosen.upper));
      if (isolated) {
        t.strict++;
        if (!sample && !plan.exact && Math.abs(plan.upper)<limit && Math.abs(plan.lower)<limit)
          sample={w,k,side:x.side,alternatives:plan.alternatives,value,choice:plan.path[0]};
      }
    }
    if (!plan.regret) {
      certified++;
      if (!plan.exact) uncertainValue++;
    }
    const p=prove(sim,x,k,w*10,true);
    assert.ok(p.lower<=value && value<=p.upper);
    checks++;
  }
}
if (process.argv.includes("--bounds")) {
  for (let trial=0;trial<160;trial++) {
    const soldiers=[[0,1,1+random(4)],[5,2,1+random(4)]];
    let terrain="S";
    for (let i=1;i<5;i++) {
      const t="MPOSM"[random(5)];
      terrain+=t;
      if (t!=="P" && random(3)) soldiers.push([i,1+random(2),1+random(3)]);
    }
    let s=make(terrain+"S",3,soldiers);
    const sim=createRoamerSimulation(s,rules);
    let x=sim.root;
    for (let i=0;i<5 && !s.result;i++) {
      verifyBounds(s,sim,x,trial<16 ? 6 : 4);
      const legal=getLegalIntents(s,terrains,units), m=legal[random(legal.length)];
      x=sim.step(x,sim.legal(x).get(sim.key(s,m)));
      s=applyIntent(s,m,"step-"+i,terrains,units,conditions).state;
    }
  }
  assert.equal(checks,2067);
  assert.equal(direct[16].certified,654);
  assert.equal(direct[16].lost,0);
  assert.deepEqual([1,4,16].map(w=>orderedStats[w].certified),[194,503,658]);
  for (const v of Object.values(orderedStats)) assert.equal(v.lost,0);
  assert.equal(summary[16].cases,668);
  assert.ok(summary[16].optimal>summary[16].oldOptimal);
  console.log({checks,certified,uncertainValue,nativeEdges,summary,direct,orderedStats,sample:JSON.stringify(sample)});
  process.exit(0);
}
function verify(s,k,phase) {
  const sim=createRoamerSimulation(s,rules), x=sim.root;
  const expected=oracle(s,sim,k,phase);
  assert.equal(economy(x),oracle(s,sim,0,phase));
  if (!phase) {
    const game=orbitGame(sim,x,k,10000);
    assert.ok(game.exact);
    assert.equal(game.value,expected);
    assert.equal(replay(s,sim,game.path),expected);
  }
  if (!phase) for (const budget of [0,15,128,10000]) {
    const p=prove(sim,x,k,budget);
    assert.ok(p.edges<=budget && p.lower<=expected && expected<=p.upper);
    if (p.exact) assert.equal(replay(s,sim,p.path),expected);
    if (budget===10000) assert.ok(p.exact);
  }
  for (const w of [1,4,16,512]) {
    const r=(phase?factorPhase:sandwich)(sim,x,k,w,false);
    const key=(phase?"phase":"game")+w;
    const t=stats[key]??={cases:0,exact:0,edges:0,merged:0};
    t.cases++; t.exact+=Number(r.exact); t.edges+=r.edges; t.merged+=r.merged;
    assert.ok(r.lower<=expected && expected<=r.upper,JSON.stringify({r,expected}));
    const value=replay(s,sim,r.path);
    if (phase) assert.equal(value,r.score);
    if (r.exact) {
      assert.equal(r.lower,expected);
      assert.equal(value,expected);
    }
  }
}
if (process.argv.includes("--frontier")) {
  // A powered pair can leave a garrison, then its last unpowered
  // soldier can enter a stronghold from sea. Both cells must survive pruning.
  const landing=make("SOSMPS",6,[[0,1,2],[5,2,1]]);
  verify(landing,4,true);
  const landSim=createRoamerSimulation(landing,rules);
  assert.equal(factorPhase(landSim,landSim.root,4,10).maxGroup,3);
  for (let trial=0;trial<100;trial++) {
    const soldiers=[[0,1,1],[11,2,1]];
    let terrain="S";
    for (let i=1;i<11;i++) {
      const tile="MMMMMSOOP"[random(9)];
      terrain+=tile;
      if (tile!=="P" && !random(3)) soldiers.push([i,1+random(2),1+random(3)]);
    }
    const s=make(terrain+"S",4,soldiers);
    if (s.turn.phase==="action") verify(s,3,true);
  }
  // Separated sources on a single continuous plain with no mountain
  // between them. The fixed anchors beyond both walls prevent elimination.
  for (const m of [2,4,8,16,24]) {
    const k=4, gap=2*k+2;
    const columns=gap*Math.min(4,m)-1;
    const rows=gap*Math.ceil(m/4)-1;
    const cells=("M".repeat(columns*rows)+"P".repeat(columns*2)).split("");
    const soldiers=[[cells.length-columns,1,1],[cells.length-1,2,1]];
    for (let i=0;i<m;i++) {
      const pos=(k+Math.floor(i/4)*gap)*columns+k+(i%4)*gap;
      soldiers.push([pos,1,2]);
    }
    for (const [i] of soldiers) cells[i]="S";
    const s=make(cells.join(""),columns,soldiers);
    const sim=createRoamerSimulation(s,rules);
    const r=factorPhase(sim,sim.root,k,6);
    assert.equal(r.groups,m);
    assert.equal(r.maxGroup,19);
    assert.ok(r.exact);
    assert.equal(r.score,economy(sim.root)+Math.min(k,m));
    assert.equal(replay(s,sim,r.path),r.score);
    if (m<=2) assert.equal(oracle(s,sim,k,true),r.score);
    console.log({m,cells:cells.length,maxGroup:r.maxGroup,edges:r.edges,joins:r.joins});
  }
  process.exit(0);
}
for (let trial=0;trial<72;trial++) {
  let map="S", soldiers=[[0,1,1+random(4)],[5,2,1+random(4)]];
  for (let i=1;i<5;i++) {
    const terrain="MMMOSP"[random(6)];
    map+=terrain;
    if (terrain!=="P" && random(3)) soldiers.push([i,1+random(2),1+random(4)]);
  }
  const s=make(map+"S",3,soldiers);
  if (s.turn.phase==="action") verify(s,4,true);
  verify(s,4,false);
}
const combo=make("SSMM",2,[[0,1,3],[1,2,3],[3,1,2]]);
verify(combo,2,true);
const cs=createRoamerSimulation(combo,rules);
assert.equal(factorPhase(cs,cs.root,2,8).score,limit);
function chain(m) {
  // All active rooms are on the same connected landmass.
  const terrain="MMS".repeat(m)+"PS";
  const soldiers=[[3*m+1,2,1]];
  for (let i=0;i<m;i++) soldiers.push([3*i+1,1,2],[3*i+2,1,1]);
  return make(terrain,terrain.length,soldiers);
}
for (let m=1;m<=5;m++) verify(chain(m),m,true);
console.log({nativeEdges,stats});
for (const m of [2,4,8,12,16,20]) {
  const s=chain(m),sim=createRoamerSimulation(s,rules);
  const plan=factorPhase(sim,sim.root,m,1);
  assert.equal(plan.groups,m);
  assert.ok(plan.exact);
  assert.equal(plan.score,economy(sim.root)+m);
  assert.equal(replay(s,sim,plan.path),plan.score);
  const global=sandwich(sim,sim.root,m,16);
  console.log({m,distinct:2**m,local:plan.edges,joins:plan.joins,global:global.edges,exact:global.exact});
}
const space=new PositionSpace();

for (const w of [1,8,32,128,512,2048]) {
  const s=space.initial, sim=createRoamerSimulation(s,rules);
  const plan=sandwich(sim,sim.root,10,w);
  replay(s,sim,plan.path);
  const old=sandwich(sim,sim.root,10,w,false);
  assert.ok(old.lower<=plan.lower && old.upper>=plan.upper && old.edges===plan.edges);
  console.log("comparison",w,old.lower,old.upper,plan.lower,plan.upper,plan.regret);
  const phase=factorPhase(sim,sim.root,8,w);
  assert.equal(replay(s,sim,phase.path),phase.score);
  console.log({w,game:[plan.lower,plan.upper,plan.edges,plan.merged],phase:[phase.lower,phase.upper,phase.edges,phase.merged]});
}

for (const k of [4,6,8,10,12,14]) {
  const sim=createRoamerSimulation(space.initial,rules);
  const proof=prove(sim,sim.root,k);
  const fast=prove(sim,sim.root,k,undefined,true);
  assert.ok(fast.lower<=proof.upper && proof.lower<=fast.upper);
  if (fast.completeLine) assert.equal(replay(space.initial,sim,fast.path),fast.lower);
  console.log("reserve",k,fast.lower,fast.upper,fast.edges,fast.completeLine);
  if (proof.exact) assert.equal(replay(space.initial,sim,proof.path),proof.lower);
  if (k===10) assert.deepEqual([proof.lower,proof.upper],[2,2]);
  console.log({k,...proof,path:proof.path.length});
}

function islands(m) {
  const soldiers=[];
  for (let i=0;i<m;i++) soldiers.push([3*i,1,2],[3*i+1,2,1]);
  return make("SSP".repeat(m),3*m,soldiers);
}
for (const m of [2,3,4,6,10,20]) {
  const s=islands(m),sim=createRoamerSimulation(s,rules);
  const k=5;
  const result=orbitGame(sim,sim.root,k,20000);
  const raw=orbitGame(sim,sim.root,k,20000,false);
  assert.ok(result.exact);
  if (raw.exact) assert.equal(raw.value,result.value);
  if (m<=3) assert.equal(oracle(s,sim,k,false),result.value);
  assert.equal(replay(s,sim,result.path),result.value);
  console.log({islands:m,quotient:[result.value,result.states,result.edges,result.peak],
    raw:[raw.exact,raw.states,raw.edges]});
}
