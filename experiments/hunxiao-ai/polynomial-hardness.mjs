import assert from "node:assert/strict";
import { createMatchFromMapDefinition, coreTerrainMod, coreTerrainCatalog as terrains, coreUnitCatalog as units,
  coreMatchConditionCatalog as conditions } from "../../packages/core-content/src/index.ts";
import { getHexNeighbours, createRoamerSimulation, getLegalIntents, applyIntent,
  getPoweredUnitIds } from "../../packages/game-core/src/index.ts";
import { factorPhase, prove, economy } from "./polynomial.mjs";

const rules={patterns:coreTerrainMod.spatialPatterns,rules:coreTerrainMod.rules};
const cols=5, rows=4;
const neighbours=i=>getHexNeighbours({column:i%cols,row:Math.floor(i/cols)},{columns:cols,rows})
  .map(c=>c.column+c.row*cols);

function cycle(vertices) {
  const start=vertices[0], used=new Set([start]);
  function visit(i) {
    if (used.size===vertices.length) return neighbours(i).includes(start);
    for (const j of neighbours(i)) if (vertices.includes(j) && !used.has(j)) {
      used.add(j);
      if (visit(j)) return true;
      used.delete(j);
    }
    return false;
  }
  return visit(start);
}

function query(vertices,start,guard) {
  const n=vertices.length;
  const terrain=Array.from({length:cols*rows},(_,i)=>i===start || i===guard ? "S" :
    vertices.includes(i) ? "M" : "P").join("");
  const board=extra=>createMatchFromMapDefinition({version:1,id:"cover-test",name:"Coverage",columns:cols,terrain:terrain+(extra?"P".repeat(cols)+"S".repeat(n)+"P".repeat((cols-n%cols)%cols):""),
    terrainLegend:{M:"core/plain",S:"core/stronghold",P:"core/mountain"},players:2,teams:[1,2],
    requiredTerrainModIds:[],soldiers:[[start,1,n],[guard,2,1],...Array.from({length:extra?n:0},(_,i)=>[cols*(rows+1)+i,2,1])],
    matchConditionIds:["core/lose-all-survival-anchors","core/last-team-standing"]});
  const s=board(false);
  const sim=createRoamerSimulation(s,rules);
  const plan=factorPhase(sim,sim.root,n-1,10000);
  assert.ok(plan.exact);
  const target=economy(sim.root)+n-1;
  const hit=plan.score>=target;
  const game=prove(sim,sim.root,n-1,20000);
  assert.ok(game.exact);
  if ((game.lower>=target)!==hit) {
    if (!mismatches) console.log({vertices,start,guard,target,value:game.lower,path:game.path});
    mismatches++;
  }
  const isolated=board(true);
  const full=createRoamerSimulation(isolated,rules);
  const answer=prove(full,full.root,n-1,20000);
  assert.ok(answer.exact);
  assert.equal(answer.lower>=economy(full.root)+n-1,hit);
  // Independent native lower witness or upper strategy. On first transfer
  // the opponent can spend the entire remaining horizon reinforcing.
  if (hit) {
    let y=isolated;
    for (const key of plan.path) {
      const a=getLegalIntents(y,terrains,units).find(a=>full.key(y,a)===key);
      const r=applyIntent(y,a,"path-"+y.sequence,terrains,units,conditions);
      assert.ok(r.accepted);
      y=r.state;
    }
    assert.equal(getPoweredUnitIds(y,terrains).size,2*n+1);
  } else {
    function block(y,left) {
      if (!left || y.result) {
        assert.ok(!y.result);
        const actor=isolated.turn.currentPlayerId;
        const sign=id=>id===actor?1:-1;
        const lit=getPoweredUnitIds(y,terrains);
        const score=Object.values(y.players).reduce((v,p)=>v+sign(p.id)*p.reinforcementPoints,0)
          +Object.values(y.units).reduce((v,u)=>v+sign(u.ownerId)*(u.strength+Number(lit.has(u.id))),0);
        assert.ok(score<economy(full.root)+n-1);
        return;
      }
      const legal=getLegalIntents(y,terrains,units);
      const replies=y.turn.currentPlayerId===isolated.turn.currentPlayerId ? legal :
        [legal.find(a=>a.type==="reinforce-unit" && y.units[a.unitId].cellId==="0,5")];
      for (const a of replies) {
        assert.ok(a);
        const r=applyIntent(y,a,"block-"+left,terrains,units,conditions);
        assert.ok(r.accepted);
        block(r.state,left-1);
      }
    }
    block(isolated,n-1);
  }
  // Independent DFS through native movement commands, without the compact model.
  const hasPath=(state,remaining)=>{
    if (!remaining) return getPoweredUnitIds(state,terrains).size===n+1;
    if (state.turn.phase!=="action") return false;
    return getLegalIntents(state,terrains,units).some(a=>{
      if (a.type!=="move-unit") return false;
      const child=applyIntent(state,a,"walk-"+remaining,terrains,units,conditions);
      assert.ok(child.accepted);
      return hasPath(child.state,remaining-1);
    });
  };
  assert.equal(hasPath(s,n-1),hit);
  return hit;
}

// One board per triangular grid. The isolated friendly anchor keeps the
// unpowered starting stack alive. The enemy anchor enforces the final return.
function oneBoard(vertices,v,guard,expected) {
  const n=vertices.length;
  const area=cols*rows;
  const terrain=Array.from({length:area},(_,i)=>i===guard ? "S" :
    !vertices.includes(i) ? "P" : i===v ? "M" : "S").join("");
  const s=createMatchFromMapDefinition({version:1,id:"cycle-test",name:"Cycle",columns:cols,
    terrain:terrain+"P".repeat(cols)+"S"+"P".repeat(cols-1)+"S".repeat(n)+"P".repeat((cols-n%cols)%cols),
    terrainLegend:{M:"core/plain",S:"core/stronghold",P:"core/mountain"},players:2,teams:[1,2],
    requiredTerrainModIds:[],soldiers:[[v,1,n+1],[guard,2,n+2],[area+cols,1,1],...Array.from({length:n},(_,i)=>[area+2*cols+i,2,1])],
    matchConditionIds:["core/lose-all-survival-anchors","core/last-team-standing"]});
  const sim=createRoamerSimulation(s,rules);
  assert.equal(sim.root.t.p[sim.cells.indexOf((v%cols)+","+Math.floor(v/cols))],0);
  const target=economy(sim.root)+n-1;
  const plan=factorPhase(sim,sim.root,n,10000);
  assert.ok(plan.exact);
  assert.equal(plan.score>=target,expected);
  const actor=s.turn.currentPlayerId;
  function walk(y,left) {
    assert.ok(!y.result);
    const lit=getPoweredUnitIds(y,terrains);
    const sign=id=>id===actor?1:-1;
    const score=Object.values(y.players).reduce((v,p)=>v+sign(p.id)*p.reinforcementPoints,0)
      +Object.values(y.units).reduce((v,u)=>v+sign(u.ownerId)*(u.strength+Number(lit.has(u.id))),0);
    if (!left) return score>=target;
    const ourTurn=y.turn.currentPlayerId===actor;
    const legal=getLegalIntents(y,terrains,units);
    // On negative instances check all choices against a fixed delaying reply.
    // On positive ones prove the threshold before any handoff.
    if (!ourTurn && expected) return false;
    const actions=ourTurn ? legal : [legal.find(a=>a.type===(y.turn.phase==="action"
      ?"end-action-phase":"reinforce-unit"))];
    return actions.some(a=>{
      assert.ok(a);
      const r=applyIntent(y,a,"single-"+left,terrains,units,conditions);
      assert.ok(r.accepted);
      return walk(r.state,left-1);
    });
  }
  assert.equal(walk(s,n),expected,JSON.stringify({vertices,v,guard,expected}));
}
let tested=0,yes=0,calls=0,mismatches=0;
for (let mask=0;mask<512;mask++) {
  const vertices=Array.from({length:9},(_,i)=>i%3+1+(1+Math.floor(i/3))*cols)
    .filter((_,i)=>mask & (1<<i));
  if (vertices.length<3) continue;
  const v=vertices[0];
  const guard=v-cols-(Math.floor(v/cols)%2);
  assert.deepEqual(neighbours(guard).filter(i=>vertices.includes(i)),[v]);
  const starts=neighbours(v).filter(i=>vertices.includes(i));
  assert.ok(starts.length<=3);
  const got=starts.map(u=>query(vertices,u,guard)).some(Boolean);
  assert.equal(got,cycle(vertices),"mask "+mask);
  oneBoard(vertices,v,guard,got);
  tested++; yes+=Number(got); calls+=starts.length;
}
assert.deepEqual([tested,yes,calls,mismatches],[466,60,575,284]);
console.log({tested,yes,calls,mismatches,singleBoard:{yes,no:tested-yes}});
