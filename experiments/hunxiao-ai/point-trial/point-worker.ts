import {Projection} from "./expand-layer.mjs"
import {IdSet} from "../../../apps/web/src/rooms/ai-challenge/rust/id-set"
import pointUrl from "../../../apps/web/src/rooms/ai-challenge/rust/point.wasm?url&inline"
import {createGraph} from "../../../apps/web/src/rooms/ai-challenge/rust/graph"
import {coreTerrainCatalog as terrain,coreTerrainMod,coreUnitCatalog as units} from "@numeral-lord/core-content"
import {getLegalIntents,createRoamerSimulation} from "@numeral-lord/game-core"
import {chooseChallengeMove} from "../../../apps/web/src/rooms/ai-challenge/choose-move"
const rules={patterns:coreTerrainMod.spatialPatterns,rules:coreTerrainMod.rules}

// Legacy material odds for the display only. The sign is relative to the
// player choosing a move. Only terminals can reach either exact endpoint.
function odds(value,depth){
 if(value==null)return null
 if(Math.abs(value)===1)return (1+value)/2
 const ratio=Math.sqrt((1+Math.sqrt(5))/2)
 const a=(1+value)*(depth%2?1/ratio:ratio)
 return a/(a+1-value)
}

// One graph per rule topology. Normalize the sign to the seat, not the
// currently selected replay, sequence number or route through the UI.
const arenas=new Map()
const bytes=Uint8Array.from(atob(pointUrl.split(",")[1]),c=>c.charCodeAt(0))
const memoryStep=256*1024*1024
const hardBudget=1536*1024*1024
let budget=512*1024*1024
// Account for JS frontier maps as well as all live Wasm heaps. These
// are conservative checkpoint estimates, not browser process telemetry.
function footprint(){
 let bytes=0
 for(const a of arenas.values()){
  bytes+=a.graph.metrics().bytes
  for(const view of a.projections.values()){
   for(const level of view.levels)bytes+=96*(level.pending.size+level.seen.size+level.terminals.size)
   for(const row of view.rows)bytes+=8*(row.nodes.size+row.ends.size)
  }
 }
 return bytes
}
let epoch,current

class Arena{
 graph=createGraph(bytes,true)
 opened=new IdSet()
 projections=new Map()
 dirty=new Set()
 // If X→A→B was played before X→B was explored, inspect the other
 // intermediate position on resume. Only actual Rust edges can establish
 // a meeting. No command is assumed independent from its coordinates.
 bridges=new Set()
 indexRoutes(view){
  for(const middle of this.projections.values()){
   for(const last of middle.rows){
    if(last.id!==view.id)continue
    for(const ancestor of this.projections.values()){
     if(!ancestor.rows.some(r=>r.id===middle.id&&r.tag===0))continue
     const alt=ancestor.rows.find(r=>r.k===last.k&&r.tag===0)
     if(alt&&!this.opened.has(alt.id))this.bridges.add(alt.id)
    }
   }
  }
 }
 checks=0
 limited(){
  // A checkpoint never removes the next pending ID.
  return (++this.checks & 255)===0 && footprint()>=budget
 }
 publish(id,links){
  if(!this.opened.add(id))return
  for(const view of this.projections.values())view.publish(id,links)
 }
 expand(id){
  this.publish(id,this.graph.commands(id,true))
 }
}

function open({state,key}){
 const sim=createRoamerSimulation(state,rules)
 const topology=JSON.stringify([sim.cells,sim.adj,sim.land,sim.sea,sim.base])
 if(!arenas.has(topology))arenas.set(topology,new Arena())
 const arena=arenas.get(topology)
 const {funds,t}=sim.root
 const side=state.players[state.turn.currentPlayerId].seat===1?1:-1
 const root=side===1?sim.root:{...sim.root,side,funds:{1:funds[-1],[-1]:funds[1]},t:{...t,a:t.a.map(v=>-v)}}
 const moves=getLegalIntents(state,terrain,units).map(move=>({move,k:sim.key(state,move)}))
 const {id}=arena.graph.position(sim,[],side,false,root)
 let view=arena.projections.get(id)
 if(!view){
  const {children}=arena.graph.position(sim,moves.map(m=>m.k),side,false,root)
  const links=arena.graph.commands(id)
  const tags=new Map(Array.from(links,link=>[link>>>2,link&3]))
  if(links.length!==moves.length||children.some(c=>!tags.has(c)))throw Error('正式规则与状态图的合法指令不一致')
  arena.publish(id,links)
  const rows=moves.map(({k,move},i)=>({k,origin:move.unitId,id:children[i],tag:tags.get(children[i])}))
  view=new Projection(arena,id,rows,side,IdSet)
  arena.projections.set(id,view)
  view.seed()
  arena.indexRoutes(view)
 }
 // UI unit IDs can differ after a transposition. Map by physical command.
 const byKey=new Map(moves.map(m=>[m.k,m.move]))
 const ordered=view.rows.map(row=>byKey.get(row.k))
 if(ordered.some(m=>!m)||ordered.length!==moves.length)throw Error('同局面合法指令不一致')
 const session={view,key,moves:ordered}
 view.sessions.set(key,session)
 return session
}

function snapshot({key,view,moves}){
 const {arena,depth,solved}=view
 const horizon=Math.max(1,depth,view.horizon??0)
 const level=view.level(horizon-1)
 const rows=view.rows.map((r,i)=>{
  // A child may already have finished a deeper horizon than its siblings.
  // Publish that branch immediately and label its own depth.
  const shift=Number(r.tag===1)
  let score=null,scoreDepth=0
  for(let d=r.tag===2?1:Math.max(depth,view.levels.length);d>=1;d--){
   const v=arena.graph.cached(r.id,d-shift)
   if(!Number.isFinite(v))continue
   scoreDepth=d
   score=odds(v*view.side,d)
   break
  }
  return {move:moves[i],ends:level.rowEnds[i].size,nodes:r.nodes.size,groupNodes:r.group.nodes.size,
   branchCount:r.ends.size,groupCount:r.group.ends.size,score,scoreDepth}
 })
 return {key,rows,depth,horizon,solved,complete:depth>=horizon,expanded:view.expanded,
  counted:!level.pending.size,layerUnique:level.ends.size,
  unique:view.union.size}
}
function advance(run,resume){
 const {view}=current
 const {arena}=view
 if(resume&&footprint()>=budget){
  const needed=Math.floor(footprint()/memoryStep)+1
  budget=Math.min(hardBudget,needed*memoryStep)
 }
 view.refresh()
 if(run&&!view.solved&&footprint()<budget){
  view.horizon=view.depth+1
  const deadline=performance.now()+80
  for(const id of arena.bridges){
   if(performance.now()>=deadline||arena.limited())break
   if(!arena.opened.has(id))arena.expand(id)
   arena.bridges.delete(id)
  }
  view.step(deadline)
 }
 // Look up completions without revisiting transitions. A fold of any
 // descendant also fills cached values for its other incoming paths.
 const changed=[]
 // Finish direct parents bottom-up even if their tab is paused. At most
 // one pass per visible root is needed for a chain of new completions.
 const views=[...arena.projections.values()].reverse()
 for(let pass=0;pass<views.length;pass++){
  let progressed=false
  for(const v of views){
   const before=v.depth
   v.refresh()
   if(v.depth!==before){progressed=true;arena.folded=true}
  }
  if(!progressed)break
 }
 for(const v of views){
  if(v.depth>(v.horizon??0))v.horizon=v.depth
  if(!arena.dirty.has(v)&&v!==view&&!arena.folded)continue
  for(const session of v.sessions.values())if(session!==current)changed.push(snapshot(session))
 }
 arena.dirty.clear()
 arena.folded=false
 const memory=footprint()
 const limited=memory>=budget
 const data=snapshot(current)
 self.postMessage({...data,epoch,changed,limited,
  hard:limited&&budget>=hardBudget,memory,budget,metrics:arena.graph.metrics()})
}
self.onmessage=async({data})=>{
 try{
  if(data.more){
   if(data.epoch!==epoch)return
   if(current.deferred)current=open(current.deferred)
   advance(true,data.resume)
   return
  }
  if(data.mode==='analysis'){
   epoch=data.epoch
   if(data.cleared&&data.paused){
    // After the panel has terminated the old worker, defer even the
    // new root's transitions until the user resumes analysis.
    current={deferred:data}
    const rows=getLegalIntents(data.state,terrain,units).map(move=>({
     move,ends:0,nodes:0,groupNodes:0,branchCount:0,groupCount:0,score:null,scoreDepth:0
    }))
    self.postMessage({key:data.key,epoch,rows,depth:0,horizon:1,unique:0,expanded:0,layerUnique:0})
    return
   }
   current=open(data)
   advance(!data.paused,false)
   return
  }
  const move=await chooseChallengeMove(data.state,terrain,true,5000)
  self.postMessage({move,seq:data.state.sequence})
 }catch(e){self.postMessage({epoch,error:String(e)})}
}
