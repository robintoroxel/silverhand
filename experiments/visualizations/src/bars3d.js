// ===== shared 3D helpers: stepped strips, colours, labels, camera, charts =====
const MAGS=[[10,6,20],[43,15,76],[107,29,110],[179,50,95],[232,97,58],[249,162,63],[253,231,160]];
const DIVS=[[40,110,255],[70,120,200],[52,56,68],[230,120,50],[255,214,90]];
const lerpC=(S,t)=>{const x=Math.max(0,Math.min(1,t))*(S.length-1),j=Math.min(S.length-2,Math.floor(x)),f=x-j;return S[j].map((v,k)=>(v+(S[j+1][k]-v)*f)/255);};
const hex3=h=>[1,3,5].map(i=>parseInt(h.substr(i,2),16)/255);
const grad=S=>'linear-gradient(90deg,'+S.map(c=>'rgb('+c.join(',')+')').join(',')+')';
// cells laid along one axis inside each strip; every cell is a flat top at height h, joined to the next cell by a step
function buildStrips(nS,nC,cell,axis,walls){
  const per=walls?8:4,V=nS*nC*per,pos=new Float32Array(V*3),col=new Float32Array(V*3),idx=[];
  let v=0;const put=(x,y,z,c)=>{pos[v*3]=x;pos[v*3+1]=y;pos[v*3+2]=z;col[v*3]=c[0];col[v*3+1]=c[1];col[v*3+2]=c[2];return v++;};
  for(let i=0;i<nS;i++){let prev=null;
    for(let j=0;j<nC;j++){const k=cell(i,j);if(!k){prev=null;continue;}const {x0,x1,z0,z1,h,c}=k,dk=c.map(q=>q*.55);
      const a=put(x0,h,z0,c),b=put(x1,h,z0,c),cc=put(x1,h,z1,c),d=put(x0,h,z1,c);idx.push(a,d,b,b,d,cc);
      if(walls){const a0=put(x0,0,z0,dk),b0=put(x1,0,z0,dk),c0=put(x1,0,z1,dk),d0=put(x0,0,z1,dk);
        if(axis==='x'){idx.push(a0,a,b0,b0,a,b, d,d0,cc,cc,d0,c0);}else{idx.push(a,a0,d,d,a0,d0, b0,b,c0,c0,b,cc);}}
      if(prev&&!k.brk){if(axis==='x')idx.push(prev.b,prev.c,a,a,prev.c,d);else idx.push(prev.d,prev.c,a,a,prev.c,b);}
      prev={a,b,c:cc,d};}}
  const g=new THREE.BufferGeometry();g.setAttribute('position',new THREE.BufferAttribute(pos.subarray(0,v*3),3));g.setAttribute('color',new THREE.BufferAttribute(col.subarray(0,v*3),3));
  g.setIndex(v>65535?new THREE.Uint32BufferAttribute(idx,1):new THREE.Uint16BufferAttribute(idx,1));return g;}
// HTML labels that follow 3D points
function makeLabeler(box,cam){const L=[];return {
  add(cls,text,p,dot,group){const el=document.createElement('div');el.className='lb '+cls;if(dot){const i=document.createElement('i');i.style.background=dot;el.appendChild(i);}el.appendChild(document.createTextNode(text));box.appendChild(el);L.push({el,p:new THREE.Vector3(...p),cls,group:group||''});return el;},
  clear(group){for(let k=L.length-1;k>=0;k--)if(L[k].group===group){L[k].el.remove();L.splice(k,1);}},
  place(){const w=innerWidth,h=innerHeight,v=new THREE.Vector3(),taken=[];for(const o of L){v.copy(o.p).project(cam);const x=(v.x+1)/2*w,y=(1-v.y)/2*h;let vis=v.z<1&&x>-60&&x<w+60&&y>-30&&y<h+30;
    if(vis&&!o.cls.includes('free')){const key=o.cls;if(taken.some(t=>t[2]===key&&Math.abs(t[1]-y)<14&&Math.abs(t[0]-x)<(o.cls.includes('rot')?12:120)))vis=false;else taken.push([x,y,key]);}
    o.el.hidden=!vis;if(vis){o.el.style.left=x+'px';o.el.style.top=y+'px';}}}};}
function flyCam(cam,ctl,pos,tgt,ms){const f=cam.position.clone(),tf=ctl.target.clone(),to=new THREE.Vector3(...pos),tt=new THREE.Vector3(...tgt),t0=performance.now();
  const st=now=>{const u=Math.min(1,(now-t0)/(ms||700)),e=u<.5?4*u*u*u:1-(-2*u+2)**3/2;cam.position.lerpVectors(f,to,e);ctl.target.lerpVectors(tf,tt,e);if(u<1)requestAnimationFrame(st);};requestAnimationFrame(st);}
// small 2D line chart for detail cards
function lineChart(cvs,n,series,opt){const g=cvs.getContext('2d'),W=cvs.width,H=cvs.height,pl=84,pr=20,pt=12,pb=34;g.clearRect(0,0,W,H);
  let lo=0,hi=-Infinity;for(const s of series)for(const v of s.v)if(v===v)hi=Math.max(hi,v);if(!(hi>0))hi=1;
  const X_=i=>pl+i/(n-1)*(W-pl-pr),Y_=v=>pt+(1-(v-lo)/(hi-lo))*(H-pt-pb);
  g.strokeStyle='rgba(255,255,255,.12)';g.lineWidth=1;g.font='20px "Red Hat Text",sans-serif';g.fillStyle='rgba(255,255,255,.55)';g.textAlign='right';g.textBaseline='middle';
  [lo,hi/2,hi].forEach(v=>{const y=Y_(v);g.beginPath();g.moveTo(pl,y);g.lineTo(W-pr,y);g.stroke();g.fillText(opt.fmt(v),pl-8,y);});
  g.textAlign='center';g.textBaseline='top';(opt.ticks||[]).forEach(([i,t])=>g.fillText(t,X_(i),H-pb+8));
  for(const s of series){g.strokeStyle=s.c;g.lineWidth=s.w||2.5;g.setLineDash(s.dash?[8,6]:[]);g.beginPath();let pen=false;s.v.forEach((v,i)=>{if(v!==v){pen=false;return;}pen?g.lineTo(X_(i),Y_(v)):g.moveTo(X_(i),Y_(v));pen=true;});g.stroke();}
  g.setLineDash([]);(opt.dots||[]).forEach(([i,v,c])=>{if(v!==v)return;g.fillStyle=c;g.beginPath();g.arc(X_(i),Y_(v),6,0,6.283);g.fill();});
  if(opt.mark>=0){g.strokeStyle='#ff8a3d';g.lineWidth=2;g.beginPath();g.moveTo(X_(opt.mark),pt);g.lineTo(X_(opt.mark),H-pb);g.stroke();}}
const fmtN=v=>v!==v?'–':v>=1e6?(v/1e6).toFixed(v>=1e7?0:1)+'M':v>=1e4?Math.round(v/1e3)+'k':v>=1e3?(v/1e3).toFixed(1)+'k':String(Math.round(v));
