const clamp=(value,min,max)=>Math.max(min,Math.min(max,value));
export function fitLayout(saved={},width=1440,height=900){
 const number=(key,fallback)=>Number.isFinite(saved[key])?saved[key]:fallback;
 const sidebar=clamp(number('sidebar',236),190,Math.max(190,Math.min(420,width-600)));
 const inspectorMax=width>1050?Math.max(240,Math.min(720,width-sidebar-356)):Math.max(240,Math.min(600,width*.7));
 return {sidebar,inspector:clamp(number('inspector',310),240,inspectorMax),composer:clamp(number('composer',58),42,Math.max(42,Math.min(320,height*.32)))};
}
function mount(){
 const root=document.documentElement,sidebar=document.getElementById('sidebar'),inspector=document.getElementById('inspector'),composer=document.querySelector('.composer-wrap');
 if(!sidebar||!inspector||!composer)return;
 const key='agis-workspace-layout-v1';let saved={};try{const data=JSON.parse(localStorage.getItem(key)||'{}');if(data&&typeof data==='object')saved=data;}catch{}
 let sizes=fitLayout(saved,innerWidth,innerHeight),drag=null;
 const persist=()=>{try{localStorage.setItem(key,JSON.stringify(sizes));}catch{}};
 const apply=()=>{sizes=fitLayout(sizes,innerWidth,innerHeight);root.style.setProperty('--sidebar-width',sizes.sidebar+'px');root.style.setProperty('--inspector-width',sizes.inspector+'px');root.style.setProperty('--composer-height',sizes.composer+'px');for(const {node,name} of handles){node.setAttribute('aria-valuenow',Math.round(sizes[name]));node.setAttribute('aria-valuemin',name==='composer'?42:name==='sidebar'?190:240);node.setAttribute('aria-valuemax',Math.floor(fitLayout({...sizes,[name]:1e9},innerWidth,innerHeight)[name]));}};
 const handles=[];
 function grip(name,label,axis,before){
  const node=document.createElement('div');node.className='resize-grip resize-'+(name==='inspector'?'detail':name);node.dataset.axis=axis;node.tabIndex=0;node.setAttribute('role','separator');node.setAttribute('aria-label',label);node.setAttribute('aria-orientation',axis==='x'?'vertical':'horizontal');node.title=label+'：拖动或使用方向键；双击恢复默认';
  if(name==='composer')composer.prepend(node);else before.parentNode.insertBefore(node,before);
  handles.push({node,name});
  const update=delta=>{sizes[name]+=delta;apply();};
  node.addEventListener('pointerdown',event=>{if(event.button!==0)return;event.preventDefault();node.setPointerCapture(event.pointerId);drag={node,name,id:event.pointerId,x:event.clientX,y:event.clientY,start:sizes[name]};node.classList.add('dragging');document.body.classList.add('is-resizing');document.body.classList.toggle('resize-y',axis==='y');});
  node.addEventListener('pointermove',event=>{if(!drag||drag.node!==node||drag.id!==event.pointerId)return;sizes[name]=drag.start+(name==='sidebar'?event.clientX-drag.x:name==='inspector'?drag.x-event.clientX:drag.y-event.clientY);apply();});
  const end=()=>{if(drag?.node!==node)return;drag=null;node.classList.remove('dragging');document.body.classList.remove('is-resizing','resize-y');persist();};
  node.addEventListener('pointerup',end);node.addEventListener('pointercancel',end);node.addEventListener('lostpointercapture',end);
  node.addEventListener('keydown',event=>{let delta=0;const step=event.shiftKey?32:8;if(axis==='x'&&['ArrowLeft','ArrowRight'].includes(event.key))delta=(event.key==='ArrowRight'?step:-step)*(name==='inspector'?-1:1);if(axis==='y'&&['ArrowUp','ArrowDown'].includes(event.key))delta=event.key==='ArrowUp'?step:-step;if(delta){event.preventDefault();update(delta);persist();}});
  node.addEventListener('dblclick',()=>{sizes[name]=name==='sidebar'?236:name==='inspector'?310:58;apply();persist();});
 }
 grip('sidebar','调整侧栏宽度','x',document.querySelector('.app-main'));
 grip('inspector','调整任务详情宽度','x',inspector);
 grip('composer','调整输入区高度','y');
 document.getElementById('layout-reset')?.addEventListener('click',()=>{sizes=fitLayout({},innerWidth,innerHeight);apply();try{localStorage.removeItem(key);}catch{}});
 window.addEventListener('resize',()=>{if(drag){drag.node.classList.remove('dragging');drag=null;}document.body.classList.remove('is-resizing','resize-y');apply();});
 apply();
}
if(typeof document!=='undefined'){if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount,{once:true});else mount();}
