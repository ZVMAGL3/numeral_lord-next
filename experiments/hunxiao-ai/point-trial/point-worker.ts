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
function value(x){
 if(x.winner)return x.winner
 let sum=0,diff=0
 for(const a of x.t.a){sum+=Math.abs(a);diff+=a}
 return diff/Math.max(1,sum)
}
function odds(v,depth){
 if(v==null)return null
 if(Math.abs(v)===1)return (1+v)/2
 const ratio=Math.sqrt((1+Math.sqrt(5))/2)
 const a=(1+v)*(depth%2?1/ratio:ratio)
 return a/(a+1-v)
}
class Arena{
 states=new Map()
 constructor(sim){this.sim=sim;this.root=this.intern(sim.root)}
 intern(x){
  const id=identity(x)
  let n=this.states.get(id)
  if(!n){
   n={id:this.states.size,x,edges:new Map(),values:new Map()}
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
  }
  return child
 }
}
class Layer{
 delta=[]
 union=new Set()
 groups=new Map()
 cursor=0
 constructor(arena,root,moves,depth){
  this.arena=arena;this.root=root;this.depth=depth
  this.rows=moves.map(({move,k})=>{
   const row={move,k,onlyTerminal:true,ends:new Set(),seen:new Set()}
   const id=move.unitId
   if(!this.groups.has(id))this.groups.set(id,new Set())
   row.group=this.groups.get(id)
   row.task=this.walk(root,k,depth,row)
   return row
  })
  this.pending=this.rows.length
 }
 add(row,id){
  row.ends.add(id);row.group.add(id)
  if(!this.union.has(id)){this.union.add(id);this.delta.push(id)}
 }
 // Membership belongs to a first move. Transitions and minimax values
 // belong to states. Reaching a shared node never re-applies its moves.
 *walk(parent,k,left,row){
  const n=this.arena.follow(parent,k)
  if(parent.x.side!==n.x.side)left--
  yield
  if(!left||n.x.winner){
   if(!n.x.winner)row.onlyTerminal=false
   this.add(row,n.id)
   return n.value??=value(n.x)
  }
  const mark=n.id*(this.depth+1)+left
  if(row.seen.has(mark)){
   if(!n.values.has(left))throw Error("检测到未换手的循环")
   return n.values.get(left)
  }
  row.seen.add(mark)
  let best=null
  for(const edge of this.arena.legal(n).keys()){
   const v=yield* this.walk(n,edge,left,row)
   best=best==null?v:n.x.side===1?Math.max(best,v):Math.min(best,v)
  }
  if(best==null)throw Error("非终局没有合法指令")
  n.values.set(left,best)
  return best
 }
 step(ms){
  const until=performance.now()+ms
  do{
   const row=this.rows[this.cursor]
   this.cursor=(this.cursor+1)%this.rows.length
   if(row.done)continue
   for(let i=0;i<64;i++){
    const result=row.task.next()
    if(result.done){
     row.done=true;row.value=result.value;row.seen.clear();this.pending--;break
    }
   }
  }while(this.pending&&performance.now()<until)
 }
}

const history=new Map()
let current,epoch
// IDs are local to an arena. Relay only newly discovered leaves, with
// their original distance measured in handoffs, through the played edges.
function propagate(session){
 const changed=[]
 let ids=session.layer.delta,depth=session.layer.depth
 session.layer.delta=[]
 const seen=new Set([session.key])
 while(ids.length&&session.parentKey&&!seen.has(session.parentKey)){
  const parent=history.get(session.parentKey)
  if(!parent||parent.arena!==session.arena)break
  seen.add(parent.key)
  depth+=Number(parent.root.x.side!==session.root.x.side)
  const index=parent.moves.findIndex(m=>m.k===session.moveKey)
  if(index<0||parent.root.edges.get(session.moveKey)!==session.root)break
  if(depth>=parent.layer.depth){
   let target=parent.layer
   if(depth>target.depth){
    if(!parent.future.has(depth))parent.future.set(depth,new Layer(parent.arena,parent.root,parent.moves,depth))
    target=parent.future.get(depth)
   }
   const row=target.rows[index],before=row.ends.size
   for(const id of ids)target.add(row,id)
   ids=target.delta;target.delta=[]
   if(row.ends.size>before){const update=snapshot(parent,target);update.key=parent.key;changed.push(update)}
  }
  session=parent
 }
 return changed
}
function matches(x,y){
 if(x.side===1)return identity(x)===identity(y)
 const t={...x.t,a:x.t.a.map(v=>-v)}
 return identity({...x,side:1,t,funds:{1:x.funds[-1],[-1]:x.funds[1]}})===identity(y)
}
function open(data){
 const {state,key,parentKey,move}=data
 const saved=history.get(key)
 if(saved){history.delete(key);history.set(key,saved);return saved}
 const sim=createRoamerSimulation(state,rules)
 const moves=getLegalIntents(state,terrain,units).map(move=>({move,k:sim.key(state,move)}))
 const parent=history.get(parentKey)
 let arena,root,depth=1,moveKey
 if(parent&&move){
  const prior=parent.moves.find(m=>JSON.stringify(m.move)===JSON.stringify(move))
  if(prior){
   const reached=parent.arena.follow(parent.root,prior.k)
   if(matches(reached.x,sim.root)){
    arena=parent.arena;root=reached;depth=Math.max(1,parent.layer.depth-Number(parent.root.x.side!==reached.x.side));moveKey=prior.k
   }
  }
 }
 if(!arena){arena=new Arena(sim);root=arena.root}
 const session={future:new Map(),arena,root,moves,layer:new Layer(arena,root,moves,depth),key,depth:0,parentKey:moveKey?parentKey:null,moveKey}
 // Replay only cached edges for a paused child. This preserves the parent's
 // discovered endpoints without generating or charging new moves.
 if(parent&&arena===parent.arena){
  for(const row of session.layer.rows){
   const child=root.edges.get(row.k)
   if(!child)continue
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
    return !left||n.x.winner?value(n.x):n.values.get(left)
   })
   if(values.every(Number.isFinite)){session.depth=inherited;session.values=values}
  }
 }
 history.set(key,session)
 // Bound inactive history, never trim candidates from an active traversal.
 while(history.size>12||new Set([...history.values()].map(s=>s.arena)).size>2)
  history.delete(history.keys().next().value)
 return session
}
function advance(run,next=false){
 const s=current
 if(next&&run&&!s.layer.pending&&!s.finished){
  const d=s.layer.depth
  const nextDepth=d===1||d%2?d+1:d+2
  const target=s.future.has(d+1)?d+1:nextDepth
  s.layer=s.future.get(target)??new Layer(s.arena,s.root,s.moves,target)
  s.future.delete(target)
 }
 const l=s.layer
 if(run&&l.pending)l.step(80)
 if(!l.pending){
  s.depth=l.depth
  s.values=l.rows.map(r=>r.value)
  s.finished=l.rows.every(r=>r.onlyTerminal)
 }
 const changed=propagate(s)
 self.postMessage({...snapshot(s),epoch,changed})
}
function snapshot(s,shown=s.layer){
 const l=shown
 let display=l
 for(const layer of s.future.values())if(layer.depth>display.depth)display=layer
 const rows=l.rows.map((r,i)=>{
  const v=s.values?.[i]??(r.done?r.value:null)
  let branch=l,group=l
  for(const layer of s.future.values()){
   if(layer.depth>branch.depth&&layer.rows[i].ends.size)branch=layer
   if(layer.depth>group.depth&&layer.rows[i].group.size)group=layer
  }
  return {move:r.move,ends:r.ends.size,group:r.group.size,
   branchDepth:branch.depth,branchCount:branch.rows[i].ends.size,
   groupDepth:group.depth,groupCount:group.rows[i].group.size,
   score:odds(v==null?null:v*s.root.x.side,s.depth||l.depth)}
 })
 return {key:s.key,rows,depth:s.depth,horizon:l.depth,
  deeper:display.depth>l.depth?display.depth:null,deeperUnique:display.union.size,
  complete:!l.pending,solved:s.finished,
  cursor:rows.length-l.pending,total:rows.length,unique:l.union.size}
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
