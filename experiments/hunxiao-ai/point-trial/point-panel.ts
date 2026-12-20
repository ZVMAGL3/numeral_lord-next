// Round once in tenths of a percent, then take the exact complement.
export function oddsPair(score,redActs){
 if(!Number.isFinite(score))return null
 const red=Math.round(Math.min(1,Math.max(0,redActs?score:1-score))*1000+1e-9)
 const actor=redActs?red:1000-red
 return {red,green:1000-red,actor}
}
const pct=n=>(n/10).toFixed(1)+'%'
export class AnalysisPanel{
 sessionNodes=0
 cache=new Map()
 keys=new WeakMap()
 keyFor(s){
  if(!s)return null
  if(!this.keys.has(s))this.keys.set(s,JSON.stringify([s.board,s.settings,s.turn,s.players,s.cells,s.units,s.sequence,s.result]))
  return this.keys.get(s)
 }
 epoch=0
 enabled=true
 state=null
 worker=null
 data=null
 target=2048
 continuous=true
 paused=false
 busy=false
 failed=false
 row=document.getElementById('analysisRow')
 toggle=document.getElementById('forever')
 pause=document.getElementById('pauseSearch')
 pump(){
  if(!this.state||!this.data||!this.worker||this.failed||this.busy||document.hidden||this.paused)return
  if(this.data?.solved)return
  if(!this.continuous&&this.data?.depth&&this.data?.visits>=this.target)return
  this.busy=true
  this.worker.postMessage({more:true,epoch:this.epoch,limit:this.continuous?512:Math.min(512,this.target-this.data.visits)})
 }
 constructor(private board,private url,private weights,private button,private label,private redraw){
  button.onclick=()=>{this.enabled=!this.enabled;redraw()}
  this.toggle.onclick=()=>{
   this.continuous=!this.continuous
   this.paused=false
   if(!this.continuous)this.target=Math.max(2048,this.data?.visits??0)
   this.paint();this.pump()
  }
  this.pause.onclick=()=>{this.paused=!this.paused;this.paint();this.pump()}
  document.addEventListener('visibilitychange',()=>this.pump())
  label.onclick=()=>{
   if(this.continuous)return
   if(this.data&&this.data.visits>=this.target){this.target=this.data.visits*2;this.paint();this.pump()}
  }
 }
 update(state,selected,map,moves,index,initial,parent){
  this.button.setAttribute('aria-pressed',String(this.enabled))
  this.selected=selected
  if(!this.enabled)state=null
  this.row.hidden=!state
  const key=this.keyFor(state)
  if(this.key!==key){
   this.key=key
   this.state=state
   this.epoch++;this.busy=false;this.failed=false
   this.data=this.cache.get(key)??null
   this.target=2048
   if(state&&!this.worker){
    const w=this.worker=new Worker(this.url)
    const fail=()=>{if(this.worker===w){this.failed=true;this.label.textContent='当前局面不支持点数分析或分析中断';w.terminate();this.worker=null}}
    w.onerror=fail
    w.onmessage=({data})=>{
     if(this.worker!==w)return
     for(const u of data.changed??[]){
      const parent=this.cache.get(u.key),row=parent?.rows[u.index]
      if(!row)continue
      parent.unique=u.unique;row.ends=u.count
      for(const r of parent.rows)if(r.move.unitId===row.move.unitId)r.group=u.group
     }
     for(const u of data.updates??[]){
      const row=this.cache.get(u.key)?.rows[u.index]
      if(row){row.score=u.value;row.hint=false}
     }
     if(data.key&&!data.error){
      this.cache.delete(data.key);this.cache.set(data.key,data)
      if(this.cache.size>128)this.cache.delete(this.cache.keys().next().value)
     }
     if(data.epoch!==this.epoch)return
     if(data.error){console.error(data.error);fail();return}
     if(!this.data)this.target=1
     if(data.sessionNodes!=null)this.sessionNodes=data.sessionNodes
     this.busy=false;this.data=data;this.paint();this.pump()
    }
   }
   if(state){
    this.busy=true
    const playedScore=this.cache.get(this.keyFor(parent))?.rows.find(r=>JSON.stringify(r.move)===JSON.stringify(moves[index-1]))?.score
    this.worker.postMessage({state,playedScore,mode:'analysis',key,parentKey:this.keyFor(parent),move:moves[index-1],
     sameActor:parent?.turn.currentPlayerId===state.turn.currentPlayerId,paused:this.paused,epoch:this.epoch})
   }
  }
  this.paint()
 }
 paint(){
  const {state:s,data,selected,label}=this
  this.toggle.setAttribute('aria-pressed',String(this.continuous))
  this.toggle.textContent=this.continuous?'∞ 持续分析':'快速分析'
  this.toggle.title=this.continuous?'切换为限次分析':'切换为持续分析'
  this.pause.hidden=!this.continuous
  this.pause.textContent=this.paused?'继续':'暂停'
  const endButton=document.getElementById('end'),alert=document.getElementById('cutAlert')
  if(!data||!s||this.failed){
   if(endButton?.dataset)delete endButton.dataset.estimate
   if(alert)alert.hidden=true
  }
  if(this.failed)return
  if(!s||!data){delete label.dataset.visits;delete label.dataset.inherited;this.board.badges([]);label.textContent='本页累计 '+this.sessionNodes.toLocaleString()+' 节点 · 正在分析…';return}
  const groups=new Map()
  const count=n=>n<10000?String(n):n<1000000?+(n/1000).toFixed(1)+'k':+(n/1000000).toFixed(2)+'M'
  const compact=n=>n<1000?n:n<995000?Number((n/1000).toPrecision(2))+'k':Number((n/1e6).toPrecision(2))+'M'
  const details=[]
  const redActs=s.players[s.turn.currentPlayerId].seat===1
  const format=v=>v==null?'…':pct(oddsPair(v,redActs).actor)
  let estimate
  for(const {move:m,score,nodes,hint,ends,group} of data.rows){
   const from=m.unitId?s.units[m.unitId].cellId:'结束阶段'
   const dest=m.destinationId??m.targetId
   const pair=oddsPair(score,redActs)
   details.push(from+(dest?' → '+dest:'')+'　'+(pair?'红 '+pct(pair.red)+' / 绿 '+pct(pair.green):'…')+'　'+(ends||'—')+' 分支　'+nodes.toLocaleString()+' 节点')
   if(!m.unitId){if(!endButton.disabled)estimate=format(score)+" · "+(ends?count(ends)+"支":"—")+" · "+(nodes?count(nodes):"—");continue}
   if(selected&&selected!==m.unitId)continue
   const id=selected?(m.destinationId??m.targetId??s.units[m.unitId].cellId):s.units[m.unitId].cellId
   const g=groups.get(id)??{score,nodes:0,hint:false,ends:selected?ends:group}
   g.hint ||= hint
   if(score!=null)g.score=g.score==null?score:Math.max(g.score,score)
   g.nodes+=nodes
   groups.set(id,g)
  }
  if(estimate!==endButton.dataset.estimate){
   if(estimate)endButton.dataset.estimate=estimate
   else delete endButton.dataset.estimate
  }
  const best=Math.max(...(selected?[...groups.values()].map(g=>g.score):data.rows.map(r=>r.score)).filter(v=>v!=null))
  this.board.badges([...groups].map(([id,{score:v,nodes,hint,ends}])=>({kind:'analysis',cellId:id,empty:!s.cells[id].unitId,active:v===best,color:v===best?0x79ebda:0xe3f2ff,text:(hint?"↗":"")+format(v)+"\n"+(ends?count(ends)+"支":"—")+"·"+(nodes?compact(nodes):"—")})))
  const side=s.players[s.turn.currentPlayerId].seat===1?'红':'绿'
  const status=data.solved?'已终局':this.paused?'已暂停':this.continuous?'计算中':'快速分析'
  const progress=data.inherited!=null?'继承分支 · 剩余 '+data.inherited+' 层':data.depth?data.depth+' 层 · '+data.reported+' 批均值':'初算中'
  const line1=side+'方候选 · '+progress+' · 第 '+data.batch+' 批 '+data.cursor+'/'+data.total+' · '+status
  const graph=data.graph
  const line2='去重分支 '+(data.unique?data.unique.toLocaleString():'—')+' · 计算节点 '+data.visits.toLocaleString()+(graph?' · 复用 '+count(data.sharedHits):'')+' · 累计 '+Math.max(data.sessionNodes,this.sessionNodes).toLocaleString()
  if(graph)details.unshift('当前引擎第 '+graph.generation+' 个缓存周期，不同换手局面 '+graph.unique+'，换手命中 '+graph.stateHits+'。当前根行动图 '+graph.actionStates+' 个状态，本周期新边汇合 '+graph.actionJoins+' 次，已算行动边命中 '+graph.stepHits+'。本页精确值及剪枝界命中 '+data.valueHits+'。')
  details.unshift('父分支 '+(data.priorNodes??0).toLocaleString()+' 节点，继承 '+(data.carried??0).toLocaleString()+' 节点。')
  const summary=line1+'\n'+line2
  if(label.textContent!==summary)label.textContent=summary
  label.title='复用为本页新边指向先前保留节点的次数。换手时对手最佳应手继承上一步的互补胜率。分支按已发现的本回合换手或提前终局去重。相同结局在各走法内分别计一次，在总数中只计一次。↗ 为继承的路线估计，子局面算完后替换。— 表示没有独立搜索计数。公共展开开销不分摊。上排为行动方估计胜率，未经实战校准。对手刚增援，兵力为己方的 √φ 倍时按 50% 计算。每批用 ln(√φ × 己方兵力 ÷ 对方兵力) 作为对数赔率，再转成概率并按同深度平均。0% 和 100% 仅代表已搜索分支。下排为分支数和计算节点数，节点含未完成层。起点合并各落点的结局，选中后分开显示。k 为千，M 为百万。\n'+details.join('\n')
 }
}
