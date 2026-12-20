import assert from "node:assert/strict";
import {pathToFileURL} from "node:url";
import {resolve} from "node:path";
import {coreTerrainCatalog as terrains, coreUnitCatalog as units, coreMatchConditionCatalog as conditions,createMatchFromMapDefinition} from "../../packages/core-content/src/index.ts";
import { realpathSync } from "node:fs";

assert(process.argv[2], "Pass the baseline checkout directory");
assert.notEqual(realpathSync(process.argv[2]), realpathSync("."), "Use a separate baseline checkout");
const load=async(root,name)=>import(pathToFileURL(resolve(root,"packages/game-core/src/"+name+".ts")).href);
const old=await load(process.argv[2],"simulation"), now=await load(".","simulation");
const oldEngine=await load(process.argv[2],"engine"), engine=await load(".","engine");
let seed=479311;
function draw(n){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return Math.floor(seed*n/2**32)}
const counts={};let calls=0, stale=0, ended=0;
for(let trial=0;trial<100;trial++){
 let terrain="S", soldiers=[[0,1,1+draw(6)],[19,2,1+draw(6)]];
 for(let i=1;i<19;i++){
   const t="MMMMMSSOOP"[draw(10)];
   terrain+=t;
   if(t!=="P"&&draw(4)) soldiers.push([i,1+draw(2),1+draw(6)]);
 }
 let x=createMatchFromMapDefinition({version:1,id:"parity",name:"Parity",columns:5,terrain:terrain+"S",
 terrainLegend:{M:"core/plain",S:"core/stronghold",O:"core/ocean",P:"core/mountain"},
 players:2,teams:[1,2],requiredTerrainModIds:[],soldiers,
 matchConditionIds:["core/lose-all-survival-anchors","core/last-team-standing"]});
 x=structuredClone(x); let y=structuredClone(x);
 const branch=now.createCommandCursor(y,terrains,units,conditions);
 for(let step=0;step<24&&!x.result;step++){
   const intents=old.getLegalIntents(x,terrains,units);
   assert.deepEqual(branch.legal(),intents);
   assert.deepEqual([...engine.getPoweredUnitIds(y,terrains)],[...oldEngine.getPoweredUnitIds(x,terrains)]);
   const before=structuredClone(y);
   const m=intents[draw(intents.length)];
   const cmd=old.createCommandFromIntent(x,m,"t"+step);
   const bad={...cmd,expectedSequence:-1};
   assert.deepEqual(branch.push(bad),oldEngine.applyCommand(x,bad,terrains,units,conditions));stale++;
   const expected=oldEngine.applyCommand(x,cmd,terrains,units,conditions);
   const result=branch.push(cmd);
   assert.deepEqual(result,expected);
   assert.deepEqual(y,before);
   assert(result.accepted);
   assert.equal(branch.pop(),y);
   assert.deepEqual(branch.pushIntent(m,cmd.commandId),expected);
   y=branch.state;x=expected.state;
   calls++;counts[m.type]=(counts[m.type]??0)+1;
 }
 if(x.result)ended++;
}
console.log({calls,stale,ended,counts});