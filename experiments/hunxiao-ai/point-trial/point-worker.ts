import {coreTerrainCatalog as terrain,coreTerrainMod,coreUnitCatalog as units,coreMatchConditionCatalog as conditions} from "@numeral-lord/core-content";
import {applyIntent,getLegalIntents,createRoamerSimulation} from "@numeral-lord/game-core";
import {chooseChallengeMove} from "../../../apps/web/src/rooms/ai-challenge/choose-move";
import {createPointEngine} from "../../../apps/web/src/rooms/ai-challenge/rust/engine";
import url from "../../../apps/web/src/rooms/ai-challenge/rust/point.wasm?url&inline";
const bytes=Uint8Array.from(atob(url.split(",")[1]),c=>c.charCodeAt(0));
let engine=createPointEngine(bytes);
let epoch,branches,finished,total,graph;
let valueHits=0,sharedHits=0;
const rules={patterns:coreTerrainMod.spatialPatterns,rules:coreTerrainMod.rules};
// Even horizons end just after the opponent reinforces. Compare the
// opponent/actor ratio to sqrt(phi), then invert to actor log odds.
const sqrtPhi=Math.sqrt((1+Math.sqrt(5))/2);
function winEstimate(diff){
 if(diff>=1)return 1;
 if(diff<=-1)return 0;
 const logOdds=Math.log(sqrtPhi)+Math.log1p(diff)-Math.log1p(-diff);
 return 1/(1+Math.exp(-logOdds))
}
// Keep compact per-position totals independently of the two resident Wasm arenas.
const history=new Map(),hot=new Map(),statistics=new WeakMap()
let currentKey,priorNodes=0,sessionNodes=0,link,inherit
// The Rust counters are cumulative within one arena. Charge each delta
// once to a command prefix tree. Never split shared root work by weight.
// Only compare endpoints within the same actor's turn. A direct handoff
// has already changed perspective, so normalize its stacks to the old actor.
function endpoint({t,funds,winner},sign){
 const key=[winner*sign,winner?0:funds[1],0,0,0]
 for(let i=0;i<t.a.length;i++){
  if(winner&&t.a[i]*winner<0)continue
  if(t.p[i])key[2+(i>>5)]|=1<<(i&31)
  if(t.a[i])key.push(i,sign*t.a[i])
 }
 return key.join(',')
}
function terminal(sim,state,move){
 const edge=sim.legal(sim.root).get(sim.key(state,move))
 return new Set([endpoint(sim.step(sim.root,edge),1)])
}
function include(target,source){
 if(!source?.size)return
 target.outcomes??=new Set()
 for(const id of source)target.outcomes.add(id)
}
function recordWork(b,root,result){
 const prev=active.previous??[]
 const next=[]
 for(const [i,row] of result.work.entries()){
  const delta=row.nodes-(prev[i]??0)
  next.push(row.nodes)
  if(i<prev.length&&delta<=0&&!row.depth)continue
  ;(b.outcomes??=new Set()).add(row.outcome)
  const path=[]
  if(root.s.turn.phase==='action'){
   if(row.moves.length)path.push(...row.moves.slice(1),-1)
  }
  for(const cell of row.buys)path.push(cell*82)
  let children=b.children??=new Map()
  for(const code of path){
   let node=children.get(code)
   if(!node)children.set(code,node={nodes:0,children:new Map()})
   ;(node.outcomes??=new Set()).add(row.outcome)
   node.nodes+=delta
   if(row.depth&&(node.depth==null||row.depth>node.depth||row.depth===node.depth&&row.value>node.value)){
    node.depth=row.depth;node.value=row.value
   }
   children=node.children
  }
 }
 active.previous=next
}
function mergeCounts(target,source,previous){
 for(const [code,node] of source){
  const old=previous?.get(code)
  const delta=node.nodes-(old?.nodes??0)
  let dest=target.get(code)
  if(!dest)target.set(code,dest={nodes:0,children:new Map()})
  include(dest,node.outcomes)
  dest.nodes+=Math.max(0,delta)
  if(node.depth&&(!dest.depth||node.depth>=dest.depth)){
   dest.depth=node.depth;dest.value=node.value
  }
  mergeCounts(dest.children,node.children,old?.children)
 }
}
function restorePrefixes(state,prior){
 if(!prior.children)return
 const sim=createRoamerSimulation(state,rules)
 const legal=sim.legal(sim.root)
 for(const child of branches){
  const m=legal.get(sim.key(state,child.move))
  if(!m)continue
  const code=m.i===undefined?-1:m.i*81+(m.j??m.i)
  // Auto-stop can skip the explicit end-action command.
  const prefix=prior.children.get(code)??(state.turn.phase==='reinforcement'?prior.children.get(-1)?.children.get(code):null)
  if(!prefix)continue
  const extra=prefix.nodes-(child.carried??0)
  include(child,prefix.outcomes)
  child.nodes+=Math.max(0,extra)
  child.children??=new Map()
  mergeCounts(child.children,prefix.children,child.previousPrefix)
  child.previousPrefix=structuredClone(prefix.children)
  child.carried=Math.max(child.carried??0,prefix.nodes)
  if(prefix.depth)child.traceScore=winEstimate(prefix.value)
 }
}
function park(){
 if(!currentKey)return
 const rows=branches.map(({move,nodes,scores,samples,display,pv,hint,reply,backed,pendingPV,replies,replyIndex,completed,children,carried,traceScore,outcomes,previousPrefix})=>({move,nodes,scores,samples,display,pv,hint,reply,backed,pendingPV,replies,replyIndex,completed,children,carried,traceScore,outcomes,previousPrefix}))
 history.delete(currentKey)
 history.set(currentKey,{rows,cursor,batch,reported,common,priorNodes,finished,link,inherit})
 if(active)hot.set(currentKey,{active,engine})
 if(history.size>128){
  const oldest=history.keys().next().value
  history.delete(oldest);hot.delete(oldest)
 }
}
function switchTo(data){
 const {state,key,parentKey,move}=data
 if(key&&currentKey===key){publish();return}
 park()
 const last=active
 currentKey=null
 start(state)
 currentKey=key
 const saved=history.get(key)
 const resident=hot.get(key)
 hot.delete(key)
 if(resident){engine=resident.engine;active=resident.active}
 else if(last){
  if(hot.size>=2){
   const oldest=hot.keys().next().value
   engine=hot.get(oldest).engine;hot.delete(oldest)
  }else engine=createPointEngine(bytes)
 }
 graph=statistics.get(engine)
 priorNodes=0;link=null;inherit=null
 if(saved){
  for(const [i,row] of saved.rows.entries())Object.assign(branches[i],row)
  ;({cursor,batch,reported,common,priorNodes,finished,link,inherit}=saved)
  if(data.sameActor&&link?.key===parentKey){
   const prior=history.get(parentKey)?.rows[link.index]
   if(prior){
    restorePrefixes(state,prior)
    priorNodes=prior.nodes
   }
  }
  publish();return
 }
 const parent=history.get(parentKey)
 const index=move&&parent?parent.rows.findIndex(r=>JSON.stringify(r.move)===JSON.stringify(move)):-1
 const prior=parent?.rows[index]
 if(prior){
  priorNodes=prior.nodes
  link={key:parentKey,index,flip:!data.sameActor}
  if(!data.sameActor&&prior.completed&&prior.display!=null&&!prior.backed){
   // Re-root the exact reply set that was used to price this handoff.
   for(const b of branches){
    const row=prior.completed.find(x=>JSON.stringify(x.move)===JSON.stringify(b.move))
    if(!row)throw Error('换手应手不匹配')
    Object.assign(b,structuredClone(row))
   }
   common=parent.common;reported=parent.reported;batch=parent.batch
   publish();return
  }
  if(data.sameActor)restorePrefixes(state,prior)
  const value=data.playedScore??prior.backed?.value??prior.display??prior.hint
  const pv=data.sameActor?prior.pv:prior.reply
  if(pv&&value!=null){
   const sim=createRoamerSimulation(state,rules)
   const code=state.turn.phase==='action'?(pv.moves[data.sameActor?1:0]??-1):pv.buys.length?pv.buys[0]*82:-1
   const legal=sim.legal(sim.root)
   const child=branches.find(b=>{
    const m=legal.get(sim.key(state,b.move))
    return m&&(m.i===undefined?-1:m.i*81+(m.j??m.i))===code
   })
   if(child&&child.score===undefined){
    child.pv={moves:state.turn.phase==='action'?pv.moves.slice(1):[],buys:pv.buys.slice(child.move.type==='reinforce-unit'?1:0)}
    child.reply=prior.reply
    child.hint=data.sameActor?value:1-value
    inherit={depth:Math.max(0,(prior.backed?.depth??parent.inherit?.depth??parent.common)-Number(link.flip))}
   }
  }
 }
 if(data.paused||priorNodes||prior?.outcomes?.size)publish()
 else analyze()
}
function start(state){

 const legal=getLegalIntents(state,terrain,units);
 branches=[];
 for(const move of legal){
  if(move.type==='end-reinforcement-phase'&&legal.length>1)continue;
  const r=applyIntent(state,move,'point-check',terrain,units,conditions);
  if(!r.accepted)continue;
  if(r.state.result){branches.push({move,outcomes:terminal(createRoamerSimulation(state,rules),state,move),score:r.state.result.winningTeamIds.includes(state.players[state.turn.currentPlayerId].teamId)?1:-1});continue}
  if(r.state.turn.currentPlayerId!==state.turn.currentPlayerId){
   const s=r.state,sim=createRoamerSimulation(s,rules)
   const replies=getLegalIntents(s,terrain,units).map(m=>{
    const t=applyIntent(s,m,'reply-check',terrain,units,conditions)
    const score=t.state.result?(t.state.result.winningTeamIds.includes(s.players[s.turn.currentPlayerId].teamId)?1:-1):undefined
    return {move:m,outcomes:t.state.result?terminal(sim,s,m):undefined,nodes:0,samples:new Map(),scores:new Map(),score}
   })
   branches.push({move,s,sim,replies,replyIndex:0,outcomes:new Set([endpoint(sim.root,-1)])});continue
  }
  const after=move.type==='reinforce-unit';
  const s=after?r.state:state;
  branches.push({move,s,sim:createRoamerSimulation(s,rules),legal:after?getLegalIntents(s,terrain,units):[move]})
 }
 total=branches.length;resetStream()
}
// Only one Wasm tree is resident. Resume it until its capacity is reached,
// then keep its completed horizons and advance to the next legal root.
let cursor,batch,active,reported,common;
function resetStream(){
 cursor=batch=reported=common=0;active=null;
 for(const b of branches){b.nodes=0;b.scores=new Map();b.samples=new Map()}
 finished=branches.every(b=>b.score!==undefined)
}
// Vary legal edge order only. Keep cell indices, topology and rules intact.
function traversal(sim,round){
 if(!round)return sim;
 let seed=Math.imul(round,0x9e3779b1)>>>0;
 const adj=sim.adj.map(row=>{
  const a=Array.from(row);
  for(let i=a.length-1;i>0;i--){
   seed=(Math.imul(seed,1664525)+1013904223)>>>0;
   const j=Math.floor(seed*(i+1)/4294967296);
   [a[i],a[j]]=[a[j],a[i]]
  }
  return a
 });
 return {...sim,adj}
}
// Back up completed child values on the played path. The unvisited
// siblings keep their own estimates. No normalisation across siblings.
function propagate(){
 const updates=[]
 if(!link||inherit||!common)return updates
 let rows=branches,edge=link,depth=common
 const visited=new Set([currentKey])
 while(edge&&!visited.has(edge.key)){
  const parent=history.get(edge.key)
  if(!parent)break
  visited.add(edge.key)
  const scores=rows.map(b=>b.score===undefined?(b.backed?.value??b.display):winEstimate(b.score))
  if(!scores.every(Number.isFinite))break
  const best=Math.max(...scores)
  const value=edge.flip?1-best:best
  const target=parent.rows[edge.index]
  if(edge.flip&&!target?.replies)depth++
  if(!target||depth<(target.backed?.depth??parent.common))break
  target.backed={value,depth}
  updates.push({key:edge.key,index:edge.index,value})
  rows=parent.rows;edge=parent.link
 }
 return updates
}
function publish(){
 const union=new Set(),groups=new Map()
 for(const b of branches){
  const id=b.move.unitId
  if(!groups.has(id))groups.set(id,new Set())
  for(const outcome of b.outcomes??[]){
   union.add(outcome)
   groups.get(id).add(outcome)
  }
 }
 // A descendant can discover new continuations after the parent was parked.
 const changed=[],seen=new Set([currentKey])
 for(let e=link;e&&!e.flip&&!seen.has(e.key);){
  const parent=history.get(e.key),row=parent?.rows[e.index]
  if(!row)break
  seen.add(e.key)
  include(row,union)
  const all=new Set(),group=new Set()
  for(const sibling of parent.rows)for(const id of sibling.outcomes??[]){
   all.add(id)
   if(sibling.move.unitId===row.move.unitId)group.add(id)
  }
  changed.push({key:e.key,index:e.index,unique:all.size,group:group.size,count:row.outcomes?.size??0})
  e=parent.link
 }
 const rows=branches.map(b=>({move:b.move,ends:b.outcomes?.size??0,group:groups.get(b.move.unitId).size,nodes:b.nodes,carried:b.carried??0,hint:!!inherit&&(b.hint!=null||b.traceScore!=null),score:b.score===undefined?(inherit?(b.hint??b.traceScore??null):(b.backed?.value??b.display??b.hint??b.traceScore??null)):winEstimate(b.score)}));
 const visits=rows.reduce((sum,row)=>sum+row.nodes,0);
 const carried=rows.reduce((sum,r)=>sum+r.carried,0)
 self.postMessage({unique:union.size,changed,graph,valueHits,sharedHits,carried,updates:propagate(),inherited:inherit?.depth,key:currentKey,sessionNodes,priorNodes,depth:common,rows,total,visits,epoch,solved:finished,batch:batch+1,reported,cursor})
}
function analyze(){
 if(finished){publish();return}
 const horizon=batch===0?4:10;
 const until=performance.now()+125;
 do{
  const root=branches[cursor]
  const b=root.replies?.[root.replyIndex]??root
  if(b.score===undefined){
   if(!active)active={sim:traversal(root.sim,batch),nodes:0,started:false};
   const r=engine(root.s,active.sim,{legal:root.replies?[b.move]:b.legal,trace:true,shared:true,width:3,maxDepth:horizon,
    maxTimeMs:active.retried?500:Math.max(90,Math.ceil(until-performance.now())),maxNodes:20000000,
    continuation:active.started?-4:-2});
   if(!r){if(active.retried)throw Error("当前局面不支持深搜");active.retried=true;break}
   graph=r.graph;statistics.set(engine,graph)
   const hits=r.hits+r.boundHits
   valueHits+=Math.max(0,hits-(active.hits??0))
   sharedHits+=Math.max(0,graph.sharedHits-(active.sharedHits??0))
   active.hits=hits;active.sharedHits=graph.sharedHits
   recordWork(b,root,r);
   const delta=r.nodes-active.nodes;
   b.nodes+=Math.max(0,delta);sessionNodes+=Math.max(0,delta);
   if(root.replies)root.nodes+=Math.max(0,delta);
   active.nodes=r.nodes;
   active.started=true;
   if(r.depth&&r.pv[0])b.pendingPV=r.pv;
   for(const row of r.iterations)b.scores.set(row.depth,row.score);
   if(r.depth===0&&delta>0)break;
   if(!r.settled&&r.depth<horizon&&r.positions<129998&&delta>0)break;
   if(!r.depth)throw Error("没有完整的搜索层");
   // An early elimination applies to this sample only.
   if(r.settled&&Math.abs(r.score)===1&&r.positions<129998)
    for(let d=r.depth+2;d<=horizon;d+=2)b.scores.set(d,r.score);
  }
  active=null;
  if(root.replies){
   if(++root.replyIndex<root.replies.length)continue
   root.replyIndex=0
  }
  if(++cursor===total){
   cursor=0;batch++;
   const live=branches.flatMap(x=>x.replies??[x]).filter(x=>x.score===undefined);
   const depth=Math.min(horizon,...live.map(x=>Math.max(...x.scores.keys())));
   for(const x of live){
    for(const [d,v] of x.scores){
     if(d>depth)continue;
     const stat=x.samples.get(d)??{sum:0,n:0};
     stat.sum+=winEstimate(v);stat.n++;x.samples.set(d,stat)
    }
    x.scores.clear()
   }
   // Compare only complete batches at a shared horizon. Never mix depths.
   if(depth>=common){
    if(inherit&&depth>=inherit.depth)inherit=null
    common=depth;reported=live[0]?.samples.get(depth)?.n??batch;
    for(const x of live){
     const stat=x.samples.get(depth);
     x.display=stat.sum/stat.n
     if(x.pendingPV){[x.pv,x.reply]=x.pendingPV;x.pendingPV=null}
     if(x.backed&&depth>x.backed.depth)x.backed=null
    }
    for(const root of branches)if(root.replies){
     const value=r=>r.score===undefined?r.display:winEstimate(r.score)
     const best=root.replies.reduce((a,b)=>value(a)>=value(b)?a:b)
     // Keep partial work in its original arena. Transfer only the
     // last completed batch, including its per-reply node counts.
     root.completed=structuredClone(root.replies)
     root.display=1-value(best)
     root.reply=best.pv
    }
   }
   break
  }
 }while(performance.now()<until)
 publish()
}
self.onmessage=async({data})=>{
 try{
 if(data.more){if(data.epoch===epoch&&!finished)analyze();return}
 if(data.mode==='analysis'){epoch=data.epoch;switchTo(data);return}
 const move=await chooseChallengeMove(data.state,terrain,true,5000);
 self.postMessage({move,seq:data.state.sequence});
 }catch(e){self.postMessage({epoch,error:String(e)})}
}