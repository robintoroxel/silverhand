// ===== shared UI: zoomable canvas view + tooltip =====
const $=id=>document.getElementById(id);
function makeView(cv,opt){
  const V={cx:0,cy:0,s:1,vw:0,vh:0,dpr:1,busy:false,minS:.01},ctx=cv.getContext('2d');V.ctx=ctx;
  let need=false,bt=0,anim=0;
  V.ask=()=>{if(!need){need=true;requestAnimationFrame(t=>{need=false;ctx.setTransform(V.dpr,0,0,V.dpr,0,0);opt.draw(V,t);});}};
  // opt.ys(s, homeS): optional vertical scale (rows that should not grow as fast as time); default: same as s
  V.sy=()=>opt.ys?opt.ys(V.s,V.home()[2]):V.s;
  V.toW=(px,py)=>[V.cx+(px-V.vw/2)/V.s,V.cy+(py-V.vh/2)/V.sy()];
  V.toS=(x,y)=>[(x-V.cx)*V.s+V.vw/2,(y-V.cy)*V.sy()+V.vh/2];
  V.padL=()=>V.vw>900?352:0;
  V.home=()=>{const [x0,y0,x1,y1]=opt.world(),s=Math.min((V.vw-V.padL()-48)/(x1-x0),(V.vh-64)/(y1-y0));return [(x0+x1)/2-V.padL()/2/s,(y0+y1)/2,s];};
  const clamp=()=>{V.s=Math.max(V.minS,Math.min(opt.maxS,V.s));};
  V.resize=()=>{V.dpr=Math.min(2,devicePixelRatio||1);V.vw=innerWidth;V.vh=innerHeight;cv.width=V.vw*V.dpr;cv.height=V.vh*V.dpr;V.minS=V.home()[2]*.4;V.ask();};
  V.poke=()=>{V.busy=true;clearTimeout(bt);bt=setTimeout(()=>{V.busy=false;V.ask();},180);V.ask();};
  V.zoomAt=(px,py,f)=>{const [wx,wy]=V.toW(px,py);V.s*=f;clamp();V.cx=wx-(px-V.vw/2)/V.s;V.cy=wy-(py-V.vh/2)/V.sy();V.poke();};
  V.fly=(tx,ty,ts)=>{cancelAnimationFrame(anim);const sx=V.cx,sy=V.cy,ss=V.s,t0=performance.now();
    const step=now=>{const k=Math.min(1,(now-t0)/600),e=k<.5?4*k*k*k:1-(-2*k+2)**3/2;V.s=Math.exp(Math.log(ss)+(Math.log(ts)-Math.log(ss))*e);V.cx=sx+(tx-sx)*e;V.cy=sy+(ty-sy)*e;clamp();V.poke();if(k<1)anim=requestAnimationFrame(step);};anim=requestAnimationFrame(step);};
  V.reset=()=>V.fly(...V.home());
  const pts=new Map();let pinch=null,moved=0,lastTap=0;
  cv.addEventListener('pointerdown',e=>{cv.setPointerCapture(e.pointerId);pts.set(e.pointerId,[e.clientX,e.clientY]);moved=0;cv.classList.add('drag');if(pts.size===2){const [a,b]=[...pts.values()];pinch=Math.hypot(a[0]-b[0],a[1]-b[1]);}});
  cv.addEventListener('pointermove',e=>{
    if(!pts.has(e.pointerId)){if(e.pointerType==='mouse')opt.hover(e.clientX,e.clientY);return;}
    const p=pts.get(e.pointerId),dx=e.clientX-p[0],dy=e.clientY-p[1];pts.set(e.pointerId,[e.clientX,e.clientY]);moved+=Math.abs(dx)+Math.abs(dy);
    if(pts.size===1){V.cx-=dx/V.s;V.cy-=dy/V.sy();V.poke();hideTip();}
    else if(pts.size===2&&pinch){const [a,b]=[...pts.values()],d=Math.hypot(a[0]-b[0],a[1]-b[1]);V.zoomAt((a[0]+b[0])/2,(a[1]+b[1])/2,d/pinch);pinch=d;}});
  const up=e=>{pts.delete(e.pointerId);if(pts.size<2)pinch=null;if(!pts.size)cv.classList.remove('drag');
    if(e.type==='pointerup'&&moved<6&&e.pointerType!=='mouse'){const now=performance.now();if(now-lastTap<320)V.fly(...V.toW(e.clientX,e.clientY),V.s*2.5);else opt.hover(e.clientX,e.clientY);lastTap=now;}};
  cv.addEventListener('pointerup',up);cv.addEventListener('pointercancel',up);cv.addEventListener('pointerleave',hideTip);
  cv.addEventListener('dblclick',e=>{const [x,y]=V.toW(e.clientX,e.clientY);V.fly(x,y,V.s*2.5);});
  cv.addEventListener('wheel',e=>{e.preventDefault();const k=e.deltaMode===1?40:e.deltaMode===2?400:1;V.zoomAt(e.clientX,e.clientY,Math.exp(-e.deltaY*k*.0016));},{passive:false});
  addEventListener('keydown',e=>{if(/INPUT|SELECT/.test(e.target.tagName))return;const m={'+':1.6,'=':1.6,'-':1/1.6}[e.key];if(m)V.zoomAt(V.vw/2,V.vh/2,m);if(e.key==='0')V.reset();});
  addEventListener('resize',V.resize);
  return V;
}
function showTip(px,py,title,sub,rows){
  const t=$('tip');if(!t)return;const w=document.createElement('div'),h=document.createElement('b');h.textContent=title;w.appendChild(h);
  if(sub){const s=document.createElement('div');s.className='tsub';s.textContent=sub;w.appendChild(s);}
  for(const [l,r,col] of rows||[]){const row=document.createElement('div');row.className='row';const a=document.createElement('span'),b=document.createElement('span');
    if(col){const sw=document.createElement('i');sw.className='sw';sw.style.background=col;a.appendChild(sw);}a.appendChild(document.createTextNode(l));b.textContent=r;row.append(a,b);w.appendChild(row);}
  t.replaceChildren(w);t.hidden=false;
  if(innerWidth<=600){t.style.left='12px';t.style.top='calc(12px + env(safe-area-inset-top,0px))';return;}
  t.style.left=Math.min(innerWidth-t.offsetWidth-12,px+16)+'px';t.style.top=Math.max(8,Math.min(innerHeight-t.offsetHeight-12,py+16))+'px';
}
function hideTip(){const t=$('tip');if(t)t.hidden=true;}
function segButtons(id,cb){const bs=document.querySelectorAll('#'+id+' button');bs.forEach(b=>b.onclick=()=>{bs.forEach(x=>x.setAttribute('aria-pressed',x===b));cb(b.dataset.v);});}
function dayRows(d,n){const C=CORE,rs=[];for(let c=0;c<C.NC;c++){const r=C.R[d*C.NC+c];if(r===r)rs.push([c,r]);}rs.sort((a,b)=>b[1]-a[1]);
  const pick=rs.length>n+1?[...rs.slice(0,n),rs[rs.length-1]]:rs;
  return pick.map(([c,r])=>[C.name(c),'p'+Math.round(r*100)+' · '+C.fmt(C.value(d,c))]);}
function daySub(d){const C=CORE,b=[];if(C.HOL[d])b.push('holiday');if(C.MISS[d])b.push(C.MISS[d]+' of '+C.NC+' columns missing');const f=new Set();for(let c=0;c<C.NC;c++){const x=C.flag[d*C.NC+c];if(x>1)f.add(C.FLAGTXT[x]);}f.forEach(x=>b.push(x));b.push('unusualness p'+Math.round(C.ANOM[d]*100));return b.join(' · ');}
