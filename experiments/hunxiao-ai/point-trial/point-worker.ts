import {expandLayer} from "./expand-layer.mjs"
import {IdSet} from "../../../apps/web/src/rooms/ai-challenge/rust/id-set"
import pointUrl from "../../../apps/web/src/rooms/ai-challenge/rust/point.wasm?url&inline"
import {createGraph,firstDepth} from "../../../apps/web/src/rooms/ai-challenge/rust/graph"
import {coreTerrainCatalog as terrain,coreTerrainMod,coreUnitCatalog as units} from "@numeral-lord/core-content"
import {getLegalIntents,createRoamerSimulation} from "@numeral-lord/game-core"
import {chooseChallengeMove} from "../../../apps/web/src/rooms/ai-challenge/choose-move"
const rules={patterns:coreTerrainMod.spatialPatterns,rules:coreTerrainMod.rules}

// One immutable map, fixed seats and rules per arena. No move IDs in the key.
// Counters, exhaustion, unspent balances and phase affect legal continuations.
function identity(x){
 const {t,side,phase,funds,winner}=x
 const parts=[side,phase,funds[1],funds[-1],winner]
 for(let i=0;i<t.a.length;i++){
  const flags=t.p[i]+2*t.spent[i]+4*t.counter[i]
  if(flags||t.a[i])parts.push(i,t.a[i],flags)
 }
 return parts.join(',')
}
// UI history and commands keep their original unit IDs. The Rust graph
// owns physical IDs, legal continuations and all minimax progress.
class Arena{
 states=new Map()
 constructor(sim){
  this.sim=sim
  this.graph=createGraph(Uint8Array.from(atob(pointUrl.split(",")[1]),c=>c.charCodeAt(0)))
  this.root=this.intern(sim.root)
 }
 intern(x){
  const id=identity(x)
  let n=this.states.get(id)
  if(!n){
   n={id:this.graph.position(this.sim,[],x.side,false,x).id,x,edges:new Map(),values:new Map()}
   this.states.set(id,n)
  }
  return n
 }
 legal(n){return n.legal??=this.sim.legal(n.x)}
 follow(n,k){
  let child=n.edges.get(k)
  if(!child){
   child=this.intern(this.sim.step(n.x,this.legal(n).get(k)))
   n.edges.set(k,child)
   // Store every incoming command, including convergent action orders.
   ;(child.parents??=[]).push({node:n,k})
  }
  return child
 }
}
// Legacy material odds for the display only. The sign is relative to the
// player choosing a move. Only terminals can reach either exact endpoint.
function odds(value,depth){
 if(value==null)return null
 if(Math.abs(value)===1)return (1+value)/2
 const ratio=Math.sqrt((1+Math.sqrt(5))/2)
 const a=(1+value)*(depth%2?1/ratio:ratio)
 return a/(a+1-value)
}
class Counts{
 union=new IdSet()
 groups=new Map()
 nodeGroups=new Map()
 rows=new Map()
 constructor(moves){
  for(const {move,k} of moves){
   if(!this.groups.has(move.unitId))this.groups.set(move.unitId,new IdSet())
   if(!this.nodeGroups.has(move.unitId))this.nodeGroups.set(move.unitId,new IdSet())
   this.rows.set(k,{nodes:new IdSet(),nodeGroup:this.nodeGroups.get(move.unitId),ends:new IdSet(),group:this.groups.get(move.unitId)})
  }
 }
}
class Layer{
 delta=[]
 union=new IdSet()
 expanded=0
 constructor(arena,root,moves,depth,counts){
  this.counts=counts
  this.arena=arena;this.root=root;this.depth=depth
  const {children}=arena.graph.position(arena.sim,moves.map(m=>m.k),root.x.side,false,root.x)
  this.rows=moves.map(({move,k},i)=>{
   const child=arena.follow(root,k)
   if(child.id!==children[i])throw Error("Rust and simulation disagree on "+k)
   return {move,k,child,left:firstDepth(root.x,k,depth),onlyTerminal:true,ends:new IdSet(),totals:counts.rows.get(k)}
  })
  this.pending=true
  this.statistics=expandLayer(arena.graph,this.rows,depth,(row,id,terminal)=>{
   if(!terminal)row.onlyTerminal=false
   this.add(row,id)
  },(id,mask)=>{
   for(let i=0;mask;i++,mask>>=1n)if(mask&1n)discover(this.rows[i].totals,id)
  })
 }
 add(row,id){
  row.ends.add(id)
  include(row.totals,this.counts,id)
  if(this.union.add(id))this.delta.push(id)
 }
 // Give all generation time to the shared frontier. Minimax only reads
 // the fully generated layer, so a proof cannot steer or truncate it.
 step(ms){
  const until=performance.now()+ms
  while(!this.counted&&performance.now()<until){
   const page=this.statistics.next()
   this.counted=page.done
   if(page.value)this.expanded++
  }
  if(!this.counted)return
  for(const r of this.rows){
   if(r.done)continue
   const remaining=until-performance.now()
   if(remaining<=0)return
   const v=this.arena.graph.estimate(r.child.id,r.left,remaining)
   if(!Number.isFinite(v))return
   r.child.values.set(r.left,v)
   r.value=v;r.done=true
  }
  this.pending=false
 }
}

const history=new Map()
let current,epoch
// Follow the graph, including unplayed paths. Distinct incoming edges must
// update their own rows even if their parent's union already contains an ID.
// Accumulated endpoints are independent of a particular search horizon.
function discover(row,id){
 if(row.nodes.add(id))row.nodeGroup.add(id)
}
function include(row,counts,id){
 discover(row,id)
 if(!row.ends.add(id))return
 row.group.add(id);counts.union.add(id)
}
function propagate(session){
 const ids=session.layer.delta
 session.layer.delta=[]
 const totals=session.backfill
 session.backfill=null
 const dirty=new Set()
 if(ids.length||totals?.size||session.analysis.views.size>1){
  for(const view of session.analysis.views)if(view!==session)dirty.add(view)
 }
 if(!ids.length&&!totals?.size)return [...dirty].map(snapshot)
 const roots=new Map()
 let maxBack=0
 for(const s of history.values()){
  if(s===session||s.arena!==session.arena||s.turn>session.turn)continue
  if(!roots.has(s.root))roots.set(s.root,[])
  roots.get(s.root).push(s)
  maxBack=Math.max(maxBack,session.turn-s.turn)
 }
 if(!roots.size)return [...dirty].map(snapshot)
 const stack=[[session.root,0]],seen=new Set()
 while(stack.length){
  const [child,back]=stack.pop()
  const mark=child.id*(maxBack+1)+back
  if(seen.has(mark))continue
  seen.add(mark)
  for(const {node,k} of child.parents??[]){
   const turns=back+Number(node.x.side!==child.x.side)
   if(turns>maxBack)continue
   stack.push([node,turns])
   for(const parent of roots.get(node)??[]){
    if(session.turn-parent.turn!==turns)continue
    const depth=session.layer.depth+turns
    const index=parent.moves.findIndex(m=>m.k===k)
    if(index<0)continue
    const current=parent.layer.rows[index].totals
    const size=current.ends.size
    if(totals)for(const id of totals)include(current,parent.counts,id)
    if(depth<parent.layer.depth)for(const id of ids)include(current,parent.counts,id)
    if(size!==current.ends.size)for(const view of parent.analysis.views)dirty.add(view)
    if(depth<parent.layer.depth||!ids.length)continue
    let target=parent.layer
    if(depth>target.depth){
     if(!parent.future.has(depth))parent.future.set(depth,new Layer(parent.arena,parent.root,parent.moves,depth,parent.counts))
     target=parent.future.get(depth)
    }
    const row=target.rows[index],before=row.ends.size
    for(const id of ids)target.add(row,id)
    target.delta=[]
    if(row.ends.size>before)for(const view of parent.analysis.views)dirty.add(view)
   }
  }
 }
 return [...dirty].map(s=>snapshot(s))
}
function matches(x,y){
 if(x.side===1)return identity(x)===identity(y)
 const t={...x.t,a:x.t.a.map(v=>-v)}
 return identity({...x,side:1,t,funds:{1:x.funds[-1],[-1]:x.funds[1]}})===identity(y)
}
// Prove a commuting order by executing the same legal commands. Never
// infer independence from coordinates (supply and exhaustion can change).
function connectOrders(arena,start,path,expected){
 for(let i=1;i<path.length;i++){
  if(path.indexOf(path[i])!==i)continue
  let n=start
  for(const k of [path[i],...path.slice(0,i),...path.slice(i+1)]){
   if(n.x.winner||n.x.side!==start.x.side||!arena.legal(n).has(k))break
   n=arena.follow(n,k)
   if(n===expected)break
  }
 }
}
function open(data){
 const {state,key,parentKey,move}=data
 const saved=history.get(key)
 if(saved){history.delete(key);history.set(key,saved);return saved}
 const sim=createRoamerSimulation(state,rules)
 const moves=getLegalIntents(state,terrain,units).map(move=>({move,k:sim.key(state,move)}))
 const parent=history.get(parentKey)
 let arena,root,depth=1,turn=0,route=[]
 if(parent&&move){
  const prior=parent.moves.find(m=>JSON.stringify(m.move)===JSON.stringify(move))
  if(prior){
   const reached=parent.arena.follow(parent.root,prior.k)
   if(matches(reached.x,sim.root)){
    const flip=Number(parent.root.x.side!==reached.x.side)
    arena=parent.arena;root=reached;turn=parent.turn+flip
    route=[...parent.route,{node:parent.root,k:prior.k}]
    const path=route.map(entry=>entry.k)
    for(let i=0;i+1<route.length;i++)connectOrders(arena,route[i].node,path.slice(i),root)
    if(flip)route=[]
   }
  }
 }
 if(!arena){arena=new Arena(sim);root=arena.root}
 // A route owns UI unit IDs only. Equal physical states share the
 // actual generator, minimax results, current horizon and all counts.
 const fresh=!root.analysis
 if(fresh){
  const counts=new Counts(moves)
  root.analysis={counts,future:new Map(),layer:new Layer(arena,root,moves,depth,counts),depth:0,views:new Set()}
 }
 const analysis=root.analysis
 const commands=new Map(moves.map(m=>[m.k,m]))
 const ordered=analysis.layer.rows.map(r=>commands.get(r.k))
 if(ordered.some(m=>!m)||ordered.length!==moves.length)throw Error('同局面合法指令不一致')
 const session={analysis,arena,root,moves:ordered,key,turn,route,
  get layer(){return analysis.layer},get counts(){return analysis.counts},
  get depth(){return analysis.depth},get future(){return analysis.future},
  get values(){return analysis.values},get finished(){return analysis.finished}}
 analysis.views.add(session)
 // Register all legal first edges before any one branch gets CPU time.
 for(const {k} of moves)arena.follow(root,k)
 // Replay only cached edges for a paused child. This preserves the parent's
 // discovered endpoints without generating or charging new moves.
 if(fresh&&parent&&arena===parent.arena){
  for(const row of session.layer.rows){
   const child=root.edges.get(row.k)
   if(!child)continue
   // The edge may have been registered after the child was analyzed.
   // Recover its entire history, not just the parent's current horizon.
   if(child.analysis){
    for(const id of child.analysis.counts.union)include(row.totals,session.counts,id)
   }
   const stack=[[child,depth-Number(child.x.side!==root.x.side)]],seen=new Set()
   while(stack.length){
    const [n,left]=stack.pop()
    if(!left||n.x.winner){
     session.layer.add(row,n.id)
     continue
    }
    const mark=n.id*(depth+1)+left
    if(seen.has(mark))continue
    seen.add(mark)
    for(const c of n.edges.values())stack.push([c,left-Number(c.x.side!==n.x.side)])
   }
  }
  const inherited=parent.depth-Number(parent.root.x.side!==root.x.side)
  if(inherited>0){
   const values=moves.map(({k})=>{
    const n=root.edges.get(k)
    if(!n)return null
    const left=inherited-Number(n.x.side!==root.x.side)
    return !left||n.x.winner?n.x.winner:n.values.get(left)
   })
   if(values.every(Number.isFinite)){analysis.depth=inherited;analysis.values=values}
  }
 }
 session.backfill=session.counts.union
 history.set(key,session)
 // Bound inactive history, never trim candidates from an active traversal.
 while(new Set([...history.values()].map(s=>s.arena)).size>2)
  history.delete(history.keys().next().value)
 return session
}
function advance(run,next=false){
 const s=current
 if(next&&run&&!s.layer.pending&&!s.finished){
  const d=s.layer.depth
  const nextDepth=d===1||d%2?d+1:d+2
  const target=s.future.has(d+1)?d+1:nextDepth
  s.analysis.layer=s.future.get(target)??new Layer(s.arena,s.root,s.moves,target,s.counts)
  s.future.delete(target)
 }
 const l=s.layer
 if(run&&l.pending)l.step(80)
 if(!l.pending){
  if(l.depth>=s.depth){
   s.analysis.depth=l.depth
   s.analysis.values=l.rows.map(r=>r.value)
  }
  s.analysis.finished=l.rows.every(r=>r.onlyTerminal)
 }
 const changed=propagate(s)
 self.postMessage({...snapshot(s),epoch,changed})
}
function snapshot(s){
 const l=s.layer
 const rows=l.rows.map((r,i)=>{
  const v=s.values?.[i]??(r.done?r.value:null)
  return {move:s.moves[i].move,ends:r.ends.size,branchCount:r.totals.ends.size,groupCount:r.totals.group.size,
   nodes:r.totals.nodes.size,groupNodes:r.totals.nodeGroup.size,
   score:odds(v==null?null:v*s.root.x.side,s.depth||l.depth)}
 })
 return {key:s.key,rows,depth:s.depth,horizon:l.depth,
  layerUnique:l.union.size,
  complete:!l.pending,solved:s.finished,
  expanded:l.expanded,counted:!!l.counted,unique:s.counts.union.size}
}
self.onmessage=async({data})=>{
 try{
  if(data.more){if(data.epoch===epoch)advance(true,true);return}
  if(data.mode==='analysis'){
   if(current&&current.key!==data.key)history.set(current.key,current)
   epoch=data.epoch
   current=open(data)
   advance(!data.paused)
   return
  }
  const move=await chooseChallengeMove(data.state,terrain,true,5000)
  self.postMessage({move,seq:data.state.sequence})
 }catch(e){self.postMessage({epoch,error:String(e)})}
}
