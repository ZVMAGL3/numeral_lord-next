// Round once in tenths of a percent, then take the exact complement.
export function oddsPair(score,redActs){
 if(!Number.isFinite(score))return null
 const red=Math.round(Math.min(1,Math.max(0,redActs?score:1-score))*1000+1e-9)
 const actor=redActs?red:1000-red
 return {red,green:1000-red,actor}
}
const pct=n=>(n/10).toFixed(1)+'%'
export class AnalysisPanel{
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
 target=1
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
  if(!this.continuous&&this.data.depth&&!this.data.cursor&&this.data.complete&&(this.data.unique>=this.target||this.data.stalled))return
  this.busy=true
  this.worker.postMessage({more:true,epoch:this.epoch})
 }
 constructor(private board,private url,private weights,private button,private label,private redraw){
  button.onclick=()=>{this.enabled=!this.enabled;redraw()}
  this.toggle.onclick=()=>{
   this.continuous=!this.continuous
   this.paused=false
   if(!this.continuous)this.target=Math.max(1,this.data?.unique??0)
   this.paint();this.pump()
  }
  this.pause.onclick=()=>{this.paused=!this.paused;this.paint();this.pump()}
  document.addEventListener('visibilitychange',()=>this.pump())
  label.onclick=()=>{
   if(this.continuous)return
   if(this.data&&!this.busy){this.target=Math.max(1,this.data.unique*2);this.data.stalled=false;this.paint();this.pump()}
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
   this.target=1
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
  this.toggle.title=this.continuous?'切换为按去重分支数分析':'切换为持续分析'
  this.pause.hidden=!this.continuous
  this.pause.textContent=this.paused?'继续':'暂停'
  const endButton=document.getElementById('end'),alert=document.getElementById('cutAlert')
  if(!data||!s||this.failed){
   if(endButton?.dataset)delete endButton.dataset.estimate
   if(alert)alert.hidden=true
  }
  if(this.failed)return
  if(!s||!data){this.board.badges([]);label.title='';label.textContent='正在分析分支…';return}
  const groups=new Map()
  const details=[]
  const redActs=s.players[s.turn.currentPlayerId].seat===1
  const format=v=>v==null?'…':pct(oddsPair(v,redActs).actor)
  let estimate
  for(const {move:m,score,hint,ends,group} of data.rows){
   const from=m.unitId?s.units[m.unitId].cellId:'结束阶段'
   const dest=m.destinationId??m.targetId
   const pair=oddsPair(score,redActs)
   details.push(from+(dest?' → '+dest:'')+'　'+(pair?'红 '+pct(pair.red)+' / 绿 '+pct(pair.green):'…')+'　'+(ends||'—')+' 支')
   if(!m.unitId){if(!endButton.disabled)estimate=format(score)+" · "+(ends?ends+"支":"—");continue}
   if(selected&&selected!==m.unitId)continue
   const id=selected?(m.destinationId??m.targetId??s.units[m.unitId].cellId):s.units[m.unitId].cellId
   const g=groups.get(id)??{score,hint:false,ends:selected?ends:group}
   g.hint ||= hint
   if(score!=null)g.score=g.score==null?score:Math.max(g.score,score)
   groups.set(id,g)
  }
  if(estimate!==endButton.dataset.estimate){
   if(estimate)endButton.dataset.estimate=estimate
   else delete endButton.dataset.estimate
  }
  const best=Math.max(...(selected?[...groups.values()].map(g=>g.score):data.rows.map(r=>r.score)).filter(v=>v!=null))
  this.board.badges([...groups].map(([id,{score:v,hint,ends}])=>({kind:'analysis',cellId:id,empty:!s.cells[id].unitId,active:v===best,color:v===best?0x79ebda:0xe3f2ff,text:(hint?"↗":"")+format(v)+"\n"+(ends?ends+"支":"—")})))
  const side=s.players[s.turn.currentPlayerId].seat===1?'红':'绿'
  const status=data.solved?'已终局':this.paused?'已暂停':this.continuous?'计算中':'快速分析'
  const progress=data.inherited!=null?'继承分支 · 剩余 '+data.inherited+' 层':data.depth?data.depth+' 层 · '+data.reported+' 批均值':'初算中'
  const line1=side+'方候选 · '+progress+' · 第 '+data.batch+' 批 '+data.cursor+'/'+data.total+' · '+status
  const line2='去重分支 '+(data.unique?data.unique.toLocaleString()+' 支':'—')+(!this.continuous&&data.complete?(data.stalled?' · 本批无新增':'')+' · 点击加搜':'')
  const summary=line1+'\n'+line2
  if(label.textContent!==summary)label.textContent=summary
  label.title='换手时对手最佳应手继承上一步的互补胜率。分支按已发现的本回合换手或提前终局去重。相同结局在各走法内分别计一次，在总数中只计一次。↗ 为继承的路线估计，子局面算完后替换。— 表示尚无分支数据。上排为行动方估计胜率，未经实战校准。对手刚增援，兵力为己方的 √φ 倍时按 50% 计算。每批用 ln(√φ × 己方兵力 ÷ 对方兵力) 作为对数赔率，再转成概率并按同深度平均。0% 和 100% 仅代表已搜索分支。下排为去重分支数。起点合并各落点的结局，选中后分开显示。\n'+details.join('\n')
 }
}
