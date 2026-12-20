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
 pump(resume=false){
  if(!this.state||!this.data||!this.worker||this.failed||this.busy||document.hidden||this.paused)return
  if(this.data?.solved)return
  if(!this.continuous&&(this.data.complete||this.data.unique>=this.target))return
  this.busy=true
  this.worker.postMessage({more:true,epoch:this.epoch,resume})
 }
 constructor(private board,private url,private weights,private button,private label,private redraw){
  const clear=document.createElement('button')
  clear.id='clearAnalysis'
  clear.textContent='清空数据'
  clear.title='暂停并清空训练室分析缓存、胜率和节点计数，保留当前对局及棋谱'
  clear.style.cssText='flex:none;font-size:11px;padding:2px 5px;line-height:1.5;border-radius:6px'
  this.pause.after(clear)
  clear.onclick=()=>{
   this.worker?.terminate()
   this.worker=null
   this.cache.clear()
   this.keys=new WeakMap()
   this.key=null
   this.cleared=true
   this.data=null
   this.continuous=true
   this.paused=true
   this.epoch++
   this.redraw()
  }
  button.onclick=()=>{this.enabled=!this.enabled;redraw()}
  this.toggle.onclick=()=>{
   this.continuous=!this.continuous
   this.paused=false
   if(!this.continuous)this.target=Math.max(1,this.data?.unique??0)
   this.paint();this.pump()
  }
  this.pause.onclick=()=>{
   this.paused=!this.paused
   this.paint();this.pump(!this.paused)
  }
  document.addEventListener('visibilitychange',()=>this.pump())
  label.onclick=()=>{
   if(this.continuous)return
   if(this.data&&!this.busy){this.target=Math.max(1,this.data.unique*2);this.data.complete=false;this.paint();this.pump()}
  }
 }
 update(state,selected){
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
    const fail=(reason)=>{
     if(this.worker!==w)return
     this.failed=true;this.busy=false
     this.label.textContent='分析暂停 · '+(reason.message||reason)
     this.label.title=String(reason.message||reason)
     if(typeof reason!=='string'){w.terminate();this.worker=null}
    }
    w.onerror=fail
    w.onmessage=({data})=>{
     if(this.worker!==w)return
     for(const update of data.changed??[]){
      if(this.cache.has(update.key))this.cache.set(update.key,update)
      if(update.key===this.key){this.data=update;this.paint()}
     }
     delete data.changed
     if(data.key&&!data.error){
      this.cache.delete(data.key);this.cache.set(data.key,data)
      if(this.cache.size>128)this.cache.delete(this.cache.keys().next().value)
     }
     if(data.epoch!==this.epoch)return
     if(data.error){console.error(data.error);fail(data.error);return}
     if(!this.data)this.target=2048
     if(data.limited){this.continuous=true;this.paused=true}
     this.busy=false;this.data=data;this.paint();this.pump()
    }
   }
   if(state){
    this.busy=true
    this.worker.postMessage({state,mode:'analysis',key,paused:this.paused,epoch:this.epoch,cleared:this.cleared})
    this.cleared=false
   }
  }
  this.paint()
 }
 paint(){
  const {state:s,data,selected,label}=this
  this.toggle.setAttribute('aria-pressed',String(this.continuous))
  this.toggle.textContent=this.continuous?'∞ 持续分析':'快速分析'
  this.toggle.title=this.continuous?'切换为快速分析':'切换为持续分析'
  this.pause.hidden=!this.continuous
  this.pause.disabled=!!data?.hard
  this.pause.textContent=this.paused?'继续':'暂停'
  this.pause.title=data?.limited?(data.hard?'达到内存保护上限，保留已有数据。':'进度已保留。继续会提高当前训练室的内存预算。'):''
  const endButton=document.getElementById('end'),alert=document.getElementById('cutAlert')
  if(!data||!s||this.failed){
   if(endButton?.dataset)delete endButton.dataset.estimate
   if(alert)alert.hidden=true
  }
  if(this.failed)return
  if(!s||!data){this.board.badges([]);label.title='';label.textContent='正在分析…';return}
  const groups=new Map()
  const details=[]
  const redActs=s.players[s.turn.currentPlayerId].seat===1
  const format=v=>v==null?'…':v===1?'必胜':v===0?'必败':pct(oddsPair(v,redActs).actor)
  let estimate
  for(const {move:m,score,scoreDepth,hint,branchCount,nodes,groupNodes} of data.rows){
   const count=nodes
   const groupLabel=groupNodes
   const from=m.unitId?s.units[m.unitId].cellId:'结束阶段'
   const dest=m.destinationId??m.targetId
   const pair=oddsPair(score,redActs)
   details.push(from+(dest?' → '+dest:'')+'　'+(pair?'红 '+pct(pair.red)+' / 绿 '+pct(pair.green):'…')+(scoreDepth?'（'+scoreDepth+' 层）':'')+'　子局面 '+count+'　结局 '+branchCount)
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
  const best=Math.max(...(selected?[...groups.values()]:data.rows).map(r=>r.score).filter(Number.isFinite))
  this.board.badges([...groups].map(([id,{score:v,hint,label:count}])=>({kind:'analysis',cellId:id,empty:!s.cells[id].unitId,active:v===best,color:v===best?0x79ebda:0xe3f2ff,text:(hint?"↗":"")+format(v)+"\n"+count})))
  const side=s.players[s.turn.currentPlayerId].seat===1?'红':'绿'
  const status=data.hard?'内存保护 · 已保留进度':data.limited?'内存暂停 · 可继续':data.solved?'全部终局':this.paused?'已暂停':this.continuous?'穷举中':'快速分析'
  const progress=data.complete?data.horizon+' 层已穷举':'第 '+data.horizon+' 层'+(data.counted?'求值中':'展开中')
  const line1=side+'方 · '+progress+' · '+status
  const line2='累计展开 '+data.expanded.toLocaleString()+' · 本层结局 '+data.layerUnique.toLocaleString()+' · 累计去重 '+data.unique.toLocaleString()+(!this.continuous&&!data.solved?' · 点击加搜':'')
  const summary=line1+'\n'+line2
  if(label.textContent!==summary)label.textContent=summary
  label.title=(data.memory?'内存估算 '+Math.ceil(data.memory/1048576)+' MiB / '+data.budget/1048576+' MiB\n':'')+'每层为一方行动及增援。累计展开按局面和已换手次数去重，所有走法共享搜索进度。棋盘下排为各走法累计发现的去重子局面数，含中间局面。顶部结局只计提前终局和深度边界。胜率按各走法已完成层的双方最优兵力比估算，未经实战校准。必胜和必败只显示已证明的结果。\n'+details.join('\n')
 }
}
