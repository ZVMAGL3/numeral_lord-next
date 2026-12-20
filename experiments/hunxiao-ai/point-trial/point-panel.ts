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
  if(!this.continuous&&(this.data.complete||this.data.unique>=this.target))return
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
   if(this.data&&!this.busy){this.target=Math.max(1,this.data.unique*2);this.data.complete=false;this.paint();this.pump()}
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
     for(const update of data.changed??[]){
      if(this.cache.has(update.key))this.cache.set(update.key,update)
     }
     delete data.changed
     if(data.key&&!data.error){
      this.cache.delete(data.key);this.cache.set(data.key,data)
      if(this.cache.size>128)this.cache.delete(this.cache.keys().next().value)
     }
     if(data.epoch!==this.epoch)return
     if(data.error){console.error(data.error);fail();return}
     if(!this.data)this.target=2048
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
  for(const {move:m,score,hint,ends,branchDepth,branchCount,groupDepth,groupCount} of data.rows){
   const count=branchDepth>data.horizon?branchDepth+'层·'+branchCount+'支':ends?ends+'支':'—'
   const groupLabel=groupDepth>data.horizon?groupDepth+'层·'+groupCount+'支':groupCount?groupCount+'支':'—'
   const from=m.unitId?s.units[m.unitId].cellId:'结束阶段'
   const dest=m.destinationId??m.targetId
   const pair=oddsPair(score,redActs)
   details.push(from+(dest?' → '+dest:'')+'　'+(pair?'红 '+pct(pair.red)+' / 绿 '+pct(pair.green):'…')+'　'+(ends||'—')+' 支'+(branchDepth>data.horizon?'　子分支 '+count:''))
   if(!m.unitId){if(!endButton.disabled)estimate=format(score)+" · "+count;continue}
   if(selected&&selected!==m.unitId)continue
   const id=selected?(m.destinationId??m.targetId??s.units[m.unitId].cellId):s.units[m.unitId].cellId
   const g=groups.get(id)??{score,hint:false,label:selected?count:groupLabel}
   g.hint ||= hint
   if(score!=null)g.score=g.score==null?score:Math.max(g.score,score)
   groups.set(id,g)
  }
  if(estimate!==endButton.dataset.estimate){
   if(estimate)endButton.dataset.estimate=estimate
   else delete endButton.dataset.estimate
  }
  const best=Math.max(...(selected?[...groups.values()].map(g=>g.score):data.rows.map(r=>r.score)).filter(v=>v!=null))
  this.board.badges([...groups].map(([id,{score:v,hint,label:count}])=>({kind:'analysis',cellId:id,empty:!s.cells[id].unitId,active:v===best,color:v===best?0x79ebda:0xe3f2ff,text:(hint?"↗":"")+format(v)+"\n"+count})))
  const side=s.players[s.turn.currentPlayerId].seat===1?'红':'绿'
  const status=data.solved?'全部终局':this.paused?'已暂停':this.continuous?'穷举中':'快速分析'
  const progress=data.depth?data.depth+' 层已穷举':data.horizon+' 层计算中'
  const line1=side+'方 · '+progress+' · '+status
  const line2='第 '+data.horizon+' 层去重 '+data.unique.toLocaleString()+' 支'+(data.deeper?' · 第 '+data.deeper+' 层已发现 '+data.deeperUnique.toLocaleString()+' 支':'')+' · 已完成 '+data.cursor+'/'+data.total+' 个首步'+(!this.continuous&&!data.solved?' · 点击加搜':'')
  const summary=line1+'\n'+line2
  if(label.textContent!==summary)label.textContent=summary
  label.title='每层为一方行动及增援。分支按本层已到达的不同局面和提前终局计数，各层独立计数。标有层数的走法显示该分支最深一层已发现的结局，完整层胜率不受局部加深影响。相同结局在各走法内分别计一次，在总数中只计一次。胜率使用最近完整层的双方最优兵力比估计，未经实战校准。首层只显示已算完的走法。— 表示尚未到达结局。\n'+details.join('\n')
 }
}
