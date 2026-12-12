// ===== 20 years of daily new-row counts for 30 pipeline tables =====
const ROWS=(()=>{
const Y0=2006,NY=20,T0=Date.UTC(Y0,0,1),MS=864e5,ND=Math.round((Date.UTC(Y0+NY,0,1)-T0)/MS);
const dow=d=>(d+6)%7,MON=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'],DOW=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
const dayOf=(y,m,dd)=>Math.round((Date.UTC(y,m,dd)-T0)/MS);
const ymd=d=>{const t=new Date(T0+d*MS);return [t.getUTCFullYear(),t.getUTCMonth(),t.getUTCDate()];};
const dateTxt=d=>{const [y,m,dd]=ymd(d);return DOW[dow(d)]+' '+dd+' '+MON[m]+' '+y;};
const HOL=new Uint8Array(ND),HOLN={};
function easter(Y){const a=Y%19,b=Math.floor(Y/100),c=Y%100,d=Math.floor(b/4),e=b%4,f=Math.floor((b+8)/25),g=Math.floor((b-f+1)/3),h=(19*a+b-d-g+15)%30,i=Math.floor(c/4),k=c%4,l=(32+2*e+2*i-h-k)%7,m=Math.floor((a+11*h+22*l)/451),mo=Math.floor((h+l-7*m+114)/31),da=(h+l-7*m+114)%31+1;return dayOf(Y,mo-1,da);}
for(let y=Y0;y<Y0+NY;y++){[[0,1,'New Year'],[4,1,'Labour Day'],[9,3,'Unity Day'],[11,24,'Christmas Eve'],[11,25,'Christmas'],[11,26,'Boxing Day'],[11,31,'New Year’s Eve']].forEach(([m,dd,n])=>{const d=dayOf(y,m,dd);HOL[d]=1;HOLN[d]=n;});
  [[11,27],[11,28],[11,29],[11,30],[0,2]].forEach(([m,dd])=>{const d=dayOf(y,m,dd);if(d<ND&&!HOL[d]){HOL[d]=2;HOLN[d]='Christmas break';}});
  const e=easter(y);[[-2,'Good Friday'],[1,'Easter Monday'],[39,'Ascension'],[50,'Whit Monday']].forEach(([o,n])=>{HOL[e+o]=1;HOLN[e+o]=n;});}
let sd=20061;const rnd=()=>(sd=sd*16807%2147483647)/2147483647,gau=()=>Math.sqrt(-2*Math.log(1-rnd()))*Math.cos(6.2832*rnd());
const pois=l=>{if(l<=0)return 0;if(l<40){let p=Math.exp(-l),F=p,k=0;const u=rnd();while(u>F&&k<500){k++;p*=l/k;F+=p;}return k;}return Math.max(0,Math.round(l+Math.sqrt(l)*gau()));};
const L=(y,m,d)=>dayOf(y,m,d);
// ---- tables: layer 0 sources, 1 staging, 2 marts ----
const T=[
 {n:'crm_accounts',l:0,prof:'b2b',base:35,g:.04,from:0},
 {n:'crm_contacts',l:0,prof:'b2b',base:120,g:.05,from:0},
 {n:'erp_orders',l:0,prof:'b2b',base:900,g:.06,from:0,shared:'orders'},
 {n:'erp_order_lines',l:0,prof:'b2b',base:3100,g:.06,from:0,shared:'orders'},
 {n:'erp_invoices',l:0,prof:'b2b',base:820,g:.06,from:0,shared:'orders'},
 {n:'web_events',l:0,prof:'web',base:30000,g:.17,from:L(2009,3,1)},
 {n:'payments_psp',l:0,prof:'web',base:1500,g:.09,from:L(2012,5,1)},
 {n:'support_tickets',l:0,prof:'ops',base:140,g:.05,from:L(2010,1,1)},
 {n:'warehouse_moves',l:0,prof:'ops',base:2600,g:.04,from:0},
 {n:'hr_timesheets',l:0,prof:'wk',base:420,g:.02,from:L(2015,0,5)},
 {n:'stg_customers',l:1,up:[[0,1],[1,.55]]},
 {n:'stg_orders',l:1,up:[[2,1]]},
 {n:'stg_order_lines',l:1,up:[[3,1]]},
 {n:'stg_invoices',l:1,up:[[4,1]]},
 {n:'stg_sessions',l:1,up:[[5,1/18]]},
 {n:'stg_payments',l:1,up:[[6,1]]},
 {n:'stg_tickets',l:1,up:[[7,1]]},
 {n:'stg_stock_moves',l:1,up:[[8,1]]},
 {n:'stg_timesheets',l:1,up:[[9,1]]},
 {n:'stg_products',l:1,cad:'weekly',base:300,g:.05,from:0},
 {n:'fct_sales',l:2,up:[[12,1],[11,0],[15,0]]},
 {n:'fct_revenue',l:2,up:[[13,1],[15,.2]]},
 {n:'dim_customer',l:2,up:[[10,.7]]},
 {n:'fct_web_funnel',l:2,up:[[14,1],[11,0]]},
 {n:'fct_support',l:2,up:[[16,1],[10,0]]},
 {n:'fct_inventory',l:2,up:[[17,1]]},
 {n:'fct_workforce',l:2,up:[[18,1]]},
 {n:'mart_kpi_daily',l:2,up:[[20,0],[21,0],[23,0],[24,0]],kpi:true},
 {n:'mart_finance_monthly',l:2,up:[[21,0]],cad:'monthly',base:1200,g:.06},
 {n:'snapshot_stock_weekly',l:2,up:[[17,0],[19,0]],cad:'weekly',base:6000,g:.04}];
const NT=T.length;T.forEach((t,i)=>{t.i=i;t.cad=t.cad||'daily';t.up=t.up||[];});
for(const t of T)if(t.l>0&&t.from===undefined)t.from=Math.max(0,...t.up.map(([u])=>T[u].from));
const DOWN=T.map(()=>[]);T.forEach(t=>t.up.forEach(([u])=>DOWN[u].push(t.i)));
const ANC=T.map(t=>{const s=new Set(),st=[...t.up.map(x=>x[0])];while(st.length){const u=st.pop();if(!s.has(u)){s.add(u);T[u].up.forEach(([v])=>st.push(v));}}return s;});
const DESC=T.map((t,i)=>{const s=new Set(),st=[...DOWN[i]];while(st.length){const u=st.pop();if(!s.has(u)){s.add(u);DOWN[u].forEach(v=>st.push(v));}}return s;});
// ---- events (what a team would have logged) ----
const EV=[],EVC={outage:'#ff3b5c',migration:'#8fb3ff',change:'#b48cff',load:'#ff9f43',holiday:'#cfd3dc'};
const ev=(d,type,label,tables)=>EV.push({d,type,label,tables:tables||null});
const sysOut=[L(2008,9,14),L(2013,6,2),L(2021,1,9)],schedDown=L(2016,8,12),erpMig=L(2014,2,3),gdpr=L(2018,4,25),track=L(2018,8,10),rerun=L(2019,10,20);
sysOut.forEach(d=>ev(d,'outage','Warehouse outage, caught up next day'));
ev(schedDown,'outage','Scheduler down 3 days (staging and marts)');
ev(erpMig,'migration','ERP migration: history loaded once',[2,3,4]);
ev(gdpr,'change','GDPR: fewer new contacts',[1]);
ev(track,'change','Web tracking change',[5]);
ev(rerun,'migration','Staging re-run after DB migration');
ev(L(2020,2,16),'change','Lockdown starts');
// ---- truth for sources ----
const X=T.map(()=>new Float32Array(ND).fill(NaN));
const PROF={b2b:[1,1,1,1,.95,.08,.03],web:[.97,.95,.96,.97,1,1.08,1.12],ops:[1.05,1,1,1,.95,.45,.08],wk:[1,1,1,1,1,.03,.01]};
function season(p,d){const [y,m,dd]=ymd(d),doy=d-dayOf(y,0,1);let s=1;
  if(p==='b2b'||p==='wk')s*=1-.25*Math.exp(-.5*((doy-222)/12)**2);
  if(p==='web')s*=1+.35*Math.exp(-.5*((doy-345)/12)**2);
  if(m===11&&dd>=27||m===0&&dd<=2)s*=p==='web'?.8:.25;
  return s;}
function macro(t,d){const yr=d/365.25;let f=1;
  if(d>=L(2008,9,1)&&d<L(2009,11,1))f*=t.prof==='b2b'?.82:.92;
  if(d>=L(2020,2,16)&&d<L(2020,5,1))f*=t.prof==='web'?1.4:.7;
  if(t.n==='crm_contacts'&&d>=gdpr)f*=.6;
  if(t.n==='web_events'&&d>=track)f*=2.5;
  return f*Math.exp(t.g*yr*(t.prof==='web'?1-yr/60:1));}
const shared={};
for(const t of T){if(t.l!==0)continue;const A=X[t.i];
  for(let d=t.from;d<ND;d++){let lam=t.base*PROF[t.prof][dow(d)]*season(t.prof,d)*macro(t,d);
    if(HOL[d]&&t.prof!=='web')lam*=.06;
    if(t.shared){shared[t.shared]=shared[t.shared]||new Float32Array(ND).map(()=>Math.exp(.06*gau()));lam*=shared[t.shared][d];}
    A[d]=pois(lam*Math.exp(.04*gau()));}
  if(t.n.startsWith('erp_')&&erpMig>=t.from)A[erpMig]+=A[erpMig]*250;}
// ---- incidents ----
const LOGGED=new Set();
function hit(A,d,kind){if(d<0||d>=ND||A[d]!==A[d])return;const x=A[d];
  if(kind==='fail'){A[d]=0;if(d+1<ND)A[d+1]+=x;}else if(kind==='lost'){A[d]=0;}
  else if(kind==='dup'){A[d]=2*x;}else if(kind==='part'){A[d]=Math.round(x*(.15+.45*rnd()));}}
const KINDS=['fail','fail','fail','lost','dup','dup','part','part'];
const KTXT={fail:'Load failed, caught up next day',lost:'Load failed, rows lost',dup:'Loaded twice',part:'Partial load'};
for(const t of T){if(t.l!==0)continue;const n=6+Math.floor(rnd()*9);for(let k=0;k<n;k++){const d=t.from+Math.floor(rnd()*(ND-t.from-1)),kind=KINDS[Math.floor(rnd()*KINDS.length)];
  if(HOL[d]||t.prof!=='web'&&dow(d)>=5)continue;hit(X[t.i],d,kind);if(rnd()<.35){ev(d,'load',t.n+': '+KTXT[kind].toLowerCase(),[t.i]);LOGGED.add(t.i+':'+d);}}}
sysOut.forEach(d=>{for(const t of T)if(t.l===0)hit(X[t.i],d,'fail');});
// ---- derived tables, in index order (upstream always earlier) ----
const jobInc=T.map(()=>new Map());
for(const t of T){if(t.l===0)continue;const n=t.cad==='daily'?2+Math.floor(rnd()*4):1;for(let k=0;k<n;k++){const d=t.from+Math.floor(rnd()*(ND-t.from-2));if(HOL[d])continue;const kind=['fail','fail','dup','part'][Math.floor(rnd()*4)];jobInc[t.i].set(d,kind);if(rnd()<.35){ev(d,'load',t.n+': '+KTXT[kind].toLowerCase(),[t.i]);LOGGED.add(t.i+':'+d);}}}
const USUAL=T.map(()=>new Float32Array(ND));
for(const t of T)if(t.l===0)for(let d=t.from;d<ND;d++){const v=[];for(let k=1;k<=8;k++){const x=X[t.i][d-7*k];if(d-7*k>=t.from&&x===x)v.push(x);}v.sort((a,b)=>a-b);USUAL[t.i][d]=v.length?v[v.length>>1]:0;}
for(const t of T){if(t.l===0)continue;const A=X[t.i];
  for(let d=t.from;d<ND;d++){
    if(t.cad==='weekly'&&!t.up.length){A[d]=dow(d)===0?pois(t.base*Math.exp(t.g*d/365.25)):0;continue;}
    let v=0,dead=false;
    for(const [u,w] of t.up){const x=X[u][d];if(x!==x)continue;if(T[u].cad==='daily'&&x===0&&USUAL[u][d]>3)dead=true;v+=w*x;}
    if(t.kpi)v=(d<L(2013,0,1)?80:d<L(2019,0,1)?110:140);
    if(t.cad==='weekly')v=dow(d)===0?t.base*Math.exp(t.g*d/365.25)*(1+.02*gau()):0;
    if(t.cad==='monthly')v=ymd(d)[2]===2?t.base*Math.exp(t.g*d/365.25)*(1+.03*gau()):0;
    if(t.n==='fct_sales'||t.n==='fct_web_funnel'||t.n==='fct_support')v*=1;
    A[d]=dead?0:Math.round(v*(t.kpi?1:1+.01*gau()));
  }
  // scheduler outage: staging and marts get nothing for 3 days, then everything at once
  if(t.cad==='daily'){let s=0;for(let k=0;k<3;k++){s+=A[schedDown+k];A[schedDown+k]=0;}A[schedDown+3]+=t.kpi?0:s;}
  if(t.l===1&&rerun>=t.from)A[rerun]*=2;
  jobInc[t.i].forEach((kind,d)=>hit(A,d,kind));
  // keep a running "usual" for the join rule of later tables
  for(let d=t.from;d<ND;d++){const v=[];for(let k=1;k<=8;k++){const x=A[d-7*k];if(d-7*k>=t.from&&x===x)v.push(x);}v.sort((a,b)=>a-b);USUAL[t.i][d]=v.length?v[v.length>>1]:0;}
}
Object.keys(HOLN).forEach(d=>{if(HOL[d]===1)ev(+d,'holiday',HOLN[d]);});
EV.sort((a,b)=>a.d-b.d);
// ---- usual value, spread, deviation, pattern ----
const E=T.map(()=>new Float32Array(ND).fill(NaN)),Z=T.map(()=>new Float32Array(ND).fill(NaN)),DEV=T.map(()=>new Float32Array(ND).fill(NaN)),PAT=T.map(()=>new Uint8Array(ND));
const PN=['','zero rows','partial load','loaded twice','catch-up after gap','spike','public holiday','unusual','drop'];
const PC=['','#ff3b5c','#ff9f43','#b48cff','#4fd1ff','#ffd84d','#cfd3dc','#ffffff','#ff7a8a'];
for(const t of T){const A=X[t.i];
  for(let d=t.from;d<ND;d++){const h=[];
    if(t.cad==='monthly'){const [y,m,dd]=ymd(d);for(let k=1;k<=8;k++){const dd2=dayOf(y,m-k,dd);if(dd2>=t.from&&ymd(dd2)[2]===dd){const x=A[dd2];if(x===x)h.push(x);}}}
    else for(let k=1;k<=12;k++){const dd=d-7*k;if(dd<t.from)break;if(HOL[dd])continue;const x=A[dd];if(x===x)h.push(x);}
    if(h.length<3)continue;h.sort((a,b)=>a-b);const e=h[h.length>>1],lg=h.map(x=>Math.log1p(x)),lm=Math.log1p(e),ad=lg.map(v=>Math.abs(v-lm)).sort((a,b)=>a-b);
    const sp=Math.max(1.4826*ad[ad.length>>1],.08,1/Math.sqrt(e+1)),x=A[d],z=(Math.log1p(x)-lm)/sp;
    E[t.i][d]=e;Z[t.i][d]=z;const a=Math.max(0,Math.abs(z)-2.5);DEV[t.i][d]=Math.sign(z)*1.6*Math.tanh(a/6);
    if(Math.abs(z)<3&&!(x===0&&e>=8))continue;
    let p;const prev=d>0?A[d-1]:NaN,pe=d>0?E[t.i][d-1]:NaN;
    if(x===0&&e>=8)p=HOL[d]?6:1;
    else if(HOL[d]&&x<e)p=6;
    else if(x>1.6*e&&prev===prev&&pe===pe&&prev<.5*pe)p=4;
    else if(e>=20&&x/e>=1.8&&x/e<=2.25)p=3;
    else if(x<.6*e&&Math.abs(z)>=3.5)p=2;
    else if(x>1.8*e&&Math.abs(z)>=3.5)p=5;
    else if(Math.abs(z)>=4.5)p=7;
    else continue;
    PAT[t.i][d]=p;}}
// ---- incidents: group anomalies per day, find roots via lineage ----
const INC=[];
{const bad=(t,d)=>{const p=PAT[t][d];return p&&p!==6;};
 let last=null;
 for(let d=0;d<ND;d++){const A=[];for(let t=0;t<NT;t++)if(bad(t,d))A.push(t);if(!A.length){last=null;continue;}
   const roots=A.filter(t=>![...ANC[t]].some(u=>A.includes(u)));
   const sev=A.reduce((s,t)=>s+Math.min(8,Math.abs(Z[t][d])),0);
   const key=roots.join(',');
   if(last&&last.key===key&&last.end===d-1){last.end=d;last.sev+=sev;A.forEach(t=>last.tables.add(t));continue;}
   last={start:d,end:d,key,roots,tables:new Set(A),sev};INC.push(last);}
 INC.forEach(c=>{const logged=EV.some(e=>{if(e.type==='holiday')return false;const win=e.type==='change'?c.start>=e.d-1&&c.start<=e.d+84:Math.abs(e.d-c.start)<=1;return win&&(!e.tables||e.tables.some(t=>c.tables.has(t)));});c.logged=logged;
   const r=c.roots[0],p=PAT[r][c.start];
   const all=c.roots.length>=8;
   c.title=all?'Many '+['source','staging','mart'][T[r].l]+' tables at once':T[r].n+(c.roots.length>1?' + '+(c.roots.length-1)+' more':'');
   c.what=all?'system-wide':PN[p];c.down=[...c.tables].filter(t=>!c.roots.includes(t)).length;});
 INC.sort((a,b)=>b.sev-a.sev);}
return {Y0,NY,ND,T0,MS,dow,MON,DOW,dayOf,ymd,dateTxt,HOL,HOLN,T,NT,DOWN,ANC,DESC,EV,EVC,X,E,Z,DEV,PAT,PN,PC,INC};
})();
