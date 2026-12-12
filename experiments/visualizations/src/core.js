// ===== shared synthetic data core: 10 years, 30 tables, daily grain =====
const CORE=(()=>{
const Y0=2016,NY=10,NM=NY*12,MS=864e5,T0=Date.UTC(Y0,0,1);
const ND=Math.round((Date.UTC(Y0+NY,0,1)-T0)/MS);
const mStart=new Int32Array(NM),mLen=new Int8Array(NM),dMon=new Int32Array(ND);
for(let i=0;i<NM;i++){const y=Y0+Math.floor(i/12),m=i%12,d0=Math.round((Date.UTC(y,m,1)-T0)/MS);mStart[i]=d0;mLen[i]=Math.round((Date.UTC(y,m+1,1)-Date.UTC(y,m,1))/MS);for(let d=0;d<mLen[i];d++)dMon[d0+d]=i;}
const yStart=i=>mStart[i*12];
const MON=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'],DOW=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
const dow=d=>(d+4)%7; // 2016-01-01 was a Friday
const TABLES=[
['orders','web',[['orders','n',2800],['revenue_eur','n',175000],['basket_eur','a',62]]],
['payments','web',[['amount_eur','n',190000],['fee_eur','n',3800],['failed','n',45]]],
['refunds','office',[['refunds','n',38],['refund_eur','n',2400]]],
['shipments','industry',[['parcels','n',2600],['weight_kg','n',6100],['transit_h','a',38]]],
['returns','retail',[['returns','n',140],['return_value_eur','n',8800]]],
['inventory','industry',[['stock_units','a',52000],['reorders','n',9]]],
['web_sessions','web',[['sessions','n',85000],['pageviews','n',390000],['bounce_pct','a',41]]],
['app_events','web',[['events','n',1.6e6],['crashes','n',70]]],
['signups','web',[['signups','n',260],['conversion_pct','a',2.6]]],
['support_tickets','office',[['opened','n',120],['resolved','n',115],['wait_min','a',14]]],
['call_center','office',[['calls','n',640],['handle_s','a',310]]],
['email_campaigns','office',[['sent','n',41000],['opens','n',9000],['clicks','n',1100]]],
['ad_spend','web',[['spend_eur','n',4200],['impressions','n',1.1e6],['cpc_eur','a',.46]]],
['warehouse_picks','industry',[['picks','n',21000],['pick_errors','n',14]]],
['production_line','industry',[['units','n',9500],['scrap_pct','a',1.8],['uptime_pct','a',93]]],
['energy','industry',[['kwh','n',88000],['peak_kw','a',4100]]],
['fleet','industry',[['km','n',18000],['fuel_l','n',5600]]],
['payroll_hours','office',[['hours','n',3100],['overtime_h','n',210]]],
['hr_absences','office',[['absent_staff','a',23]]],
['invoices','office',[['issued','n',160],['outstanding_eur','a',2.1e6]]],
['suppliers','industry',[['deliveries','n',22],['delay_h','a',5.5]]],
['store_footfall','store',[['visitors','n',5200],['dwell_min','a',21]]],
['pos_transactions','store',[['tx','n',1900],['items','n',5600]]],
['loyalty','retail',[['points_issued','n',310000],['redemptions','n',420]]],
['cloud_infra','infra',[['cpu_pct','a',47],['requests','n',7.4e7],['latency_ms','a',120]]],
['security','infra',[['alerts','n',6],['blocked','n',44000]]],
['reviews','web',[['reviews','n',19],['stars_avg','a',4.2]]],
['social','web',[['mentions','n',380],['sentiment','a',.31]]],
['treasury','office',[['cash_eur','a',8.4e6],['inflow_eur','n',610000]]],
['web_orders_b2b','office',[['quotes','n',4],['b2b_revenue_eur','n',52000]]]];
const COLS=[];TABLES.forEach(([t,ty,cs],ti)=>cs.forEach(([n,k,b])=>COLS.push({t,ti,ty,n,k,b})));
const NC=COLS.length,NT=TABLES.length;
let seed=20261211;const rnd=()=>(seed=seed*16807%2147483647)/2147483647;
const gR=()=>Math.sqrt(-2*Math.log(1-rnd()))*Math.cos(6.2832*rnd());
const hash=(a,b)=>{let h=Math.imul(a^0x9e3779b9,0x85ebca6b)^b;h=Math.imul(h^(h>>>16),0x7feb352d);h=Math.imul(h^(h>>>15),0x846ca68b);return (h^(h>>>16))>>>0};
const gau=h=>((h&255)+(h>>>8&255)+(h>>>16&255)+(h>>>24))/255*1.732-3.464;
const g=(t,c,w)=>Math.exp(-.5*((t-c)/w)**2),sig=x=>1/(1+Math.exp(-x));
const cb=(x,c,w,P)=>{let d=Math.abs(x-c)%P;d=Math.min(d,P-d);return Math.exp(-.5*(d/w)**2)};
const TR={web:t=>2.2*Math.log(1+t/4)+.35*sig((t-24.2)/.15),infra:t=>2.6*Math.log(1+t/5)+.25*sig((t-24.2)/.15),office:t=>.035*t-.25*g(t,24.3,.3),
retail:t=>.6*Math.log(1+t/6)+.3*sig((t-24.2)/.15),store:t=>.02*t-.05*Math.max(0,t-19)-1.6*g(t,24.25,.12)-.5*g(t,25,.3),industry:t=>.03*t-.35*g(t,24.3,.2)};
const SE={web:d=>.5*cb(d,348,14,365)+.1*Math.cos(2*Math.PI*(d-15)/365),infra:d=>.3*cb(d,348,15,365),office:d=>-.35*cb(d,222,14,365)-.9*cb(d,360,5,365),
retail:d=>.9*cb(d,350,12,365)+.25*cb(d,330,3,365),store:d=>.7*cb(d,352,10,365)-.2*cb(d,40,20,365),industry:d=>-.6*cb(d,215,10,365)-.8*cb(d,360,5,365)};
const WD={office:[.05,.04,.03,.02,-.05,-1.6,-2],retail:[-.1,-.12,-.08,-.02,.12,.3,-.5],store:[-.15,-.15,-.1,0,.2,.45,-3],web:[0,-.03,-.03,-.05,-.1,.08,.15],industry:[.05,.05,.05,.05,0,-.6,-.9],infra:[0,0,0,-.02,-.05,.02,.05]};
const HOL=new Uint8Array(ND);
function easter(Y){const a=Y%19,b=Math.floor(Y/100),c=Y%100,d=Math.floor(b/4),e=b%4,f=Math.floor((b+8)/25),q=Math.floor((b-f+1)/3),h=(19*a+b-d-q+15)%30,i=Math.floor(c/4),k=c%4,l=(32+2*e+2*i-h-k)%7,m=Math.floor((a+11*h+22*l)/451),mo=Math.floor((h+l-7*m+114)/31),da=(h+l-7*m+114)%31+1;return Math.round((Date.UTC(Y,mo-1,da)-T0)/MS);}
for(let y=0;y<NY;y++){const Y=Y0+y,dd=(m,d)=>Math.round((Date.UTC(Y,m,d)-T0)/MS);[dd(0,1),dd(4,1),dd(9,3),dd(11,25),dd(11,26)].forEach(d=>HOL[d]=1);const e=easter(Y);[-2,1,39,50].forEach(o=>{if(e+o>=0&&e+o<ND)HOL[e+o]=1});[dd(11,24),dd(11,31)].forEach(d=>HOL[d]=2);}
const LAUNCH={social:.9,reviews:1.4,security:2.1,app_events:2.6,cloud_infra:3.4,loyalty:4.2};
const tGap=new Uint8Array(NT*ND),tDup=new Uint8Array(NT*ND),tPart=new Uint8Array(NT*ND);
const V=new Float32Array(ND*NC),stuck=new Uint8Array(ND*NC),flag=new Uint8Array(ND*NC); // flag: 1 gap/not live, 2 dup, 3 partial, 4 stuck, 5 spike
for(let t=0;t<NT;t++){
  for(let i=0,n=1+Math.floor(rnd()*6);i<n;i++){const st=Math.floor(rnd()*ND),len=Math.ceil(Math.exp(rnd()*3.6));for(let d=st;d<Math.min(ND,st+len);d++)tGap[t*ND+d]=1;}
  for(let i=0,n=Math.floor(rnd()*7);i<n;i++)tDup[t*ND+Math.floor(rnd()*ND)]=1;
  for(let i=0,n=2+Math.floor(rnd()*10);i<n;i++)tPart[t*ND+Math.floor(rnd()*ND)]=1;
}
const med=new Float32Array(NC);
for(let c=0;c<NC;c++){
  const C=COLS[c],ty=C.ty,avg=C.k==='a',amp=avg?.3*(rnd()<.35?-1:1):1,gm=.5+rnd(),wp=2+7*rnd(),wph=6.3*rnd(),sp=6.3*rnd();
  const sdD=avg?.06:.18,sdMo=avg?.04:.09,launch=Math.max(0,Math.round(((LAUNCH[C.t]??0)+(rnd()<.12?rnd()*6:0))*365.2425));
  const lvl=new Float32Array(ND);
  for(let i=0,n=1+Math.floor(rnd()*5);i<n;i++){const st=Math.floor(rnd()*ND),j=(avg?.15:.4)*gR();for(let d=st;d<ND;d++)lvl[d]+=j;}
  for(let i=0,n=10+Math.floor(rnd()*40);i<n;i++){const st=Math.floor(rnd()*ND),dur=1+(-Math.log(1-rnd())*5),mag=(avg?.35:1)*(rnd()<.78?1:-1)*(.25-Math.log(1-rnd())*.55);for(let k=0;k<dur*4&&st+k<ND;k++)lvl[st+k]+=mag*Math.exp(-k/dur);}
  const stuckIv=[];if(avg&&(ty==='industry'||ty==='infra'))for(let i=0,n=1+Math.floor(rnd()*4);i<n;i++){const st=Math.floor(rnd()*ND);stuckIv.push([st,st+3+Math.floor(rnd()*70)]);}
  let rw=0,vv=0;
  for(let d=0;d<ND;d++){
    const mi=dMon[d],t=(d+.5)/365.2425,doy=d-mStart[mi-mi%12];
    rw=.993*rw+(avg?.025:.05)*gR();vv=.96*vv+.28*gR();const vol=Math.exp(.7*vv);
    let wd=WD[ty][dow(d)];const ho=HOL[d];
    if(ho===1)wd=(ty==='web'||ty==='infra')?.12:WD[ty][6];else if(ho===2&&(ty==='office'||ty==='store'||ty==='industry'))wd-=.7;
    let x=amp*(gm*TR[ty](t+20)+.15*Math.sin(2*Math.PI*t/wp+wph)+SE[ty](doy)+.1*Math.sin(2*Math.PI*doy/365+sp)+wd)+lvl[d]+rw+sdD*vol*gau(hash(c*131+3,d))+sdMo*gau(hash(c*131+5,mi));
    let f=0;
    if(!avg&&tDup[C.ti*ND+d]){x+=Math.LN2;f=2;}
    if(tPart[C.ti*ND+d]){x+=avg?.3*gau(hash(c,d)):Math.log(.08+.7*((hash(C.ti,d)&255)/255));f=3;}
    const spk=hash(c*131+13,d);if((spk&1023)<5){x+=((spk>>>10)&1?1:-1)*(avg?.4:1)*(1+((spk>>>11)&7)*.35);f=5;}
    if(d<launch||tGap[C.ti*ND+d]){x=NaN;f=1;}
    V[d*NC+c]=x;flag[d*NC+c]=f;
  }
  for(const [a,b] of stuckIv){const s0=V[a*NC+c];if(s0!==s0)continue;for(let d=a+1;d<Math.min(ND,b);d++)if(V[d*NC+c]===V[d*NC+c]){V[d*NC+c]=s0;stuck[d*NC+c]=1;flag[d*NC+c]=4;}}
  const a=[];for(let d=0;d<ND;d++){const x=V[d*NC+c];if(x===x)a.push(x);}a.sort((p,q)=>p-q);med[c]=a[a.length>>1];
  if(!avg)for(let d=0;d<ND;d++){const x=V[d*NC+c];if(x!==x||stuck[d*NC+c])continue;const lam=C.b*Math.exp(x-med[c]),u=hash(c*131+23,d)/4294967296;let k=0;
    if(lam<30){let p=Math.exp(-lam),F=p;while(u>F&&k<400){k++;p*=lam/k;F+=p;}}else k=Math.max(0,Math.round(lam+Math.sqrt(lam)*gau(hash(c*7+1,d))));
    V[d*NC+c]=Math.log((k+.1)/C.b)+med[c];}
}
const value=(d,c)=>{const x=V[d*NC+c];if(x!==x)return NaN;const C=COLS[c];let y=C.b*Math.exp(x-med[c]);if(C.k==='n')y=Math.max(0,y-.1);return y;};
// ---- global quantiles per column -> rank R in [0,1], normal score Z ----
const K=65;
function knots(arr){arr.sort();const n=arr.length,o=new Float32Array(K);if(!n)return o;for(let i=0;i<K;i++){const p=i/(K-1)*(n-1),lo=Math.floor(p),f=p-lo;o[i]=arr[lo]+(lo+1<n?(arr[lo+1]-arr[lo])*f:0);}return o;}
function rank(kn,x){if(x!==x)return NaN;if(x<=kn[0])return 0;if(x>=kn[K-1])return 1;let lo=0,hi=K-1;while(hi-lo>1){const m=(lo+hi)>>1;if(kn[m]<=x)lo=m;else hi=m;}const a=kn[lo],b=kn[hi];return (lo+(b>a?(x-a)/(b-a):.5))/(K-1);}
function ninv(p){const a=[-39.69683028665376,220.9460984245205,-275.9285104469687,138.357751867269,-30.66479806614716,2.506628277459239],b=[-54.47609879822406,161.5858368580409,-155.6989798598866,66.80131188771972,-13.28068155288572],c=[-.007784894002430293,-.3223964580411365,-2.400758277161838,-2.549732539343734,4.374664141464968,2.938163982698783],d=[.007784695709041462,.3224671290700398,2.445134137142996,3.754408661907416],pl=.02425;let q,r;
  if(p<pl){q=Math.sqrt(-2*Math.log(p));return (((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5])/((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1);}
  if(p>1-pl){q=Math.sqrt(-2*Math.log(1-p));return -(((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5])/((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1);}
  q=p-.5;r=q*q;return (((((a[0]*r+a[1])*r+a[2])*r+a[3])*r+a[4])*r+a[5])*q/(((((b[0]*r+b[1])*r+b[2])*r+b[3])*r+b[4])*r+1);}
const R=new Float32Array(ND*NC),Z=new Float32Array(ND*NC);
for(let c=0;c<NC;c++){const ok=[];for(let d=0;d<ND;d++){const x=V[d*NC+c];if(x===x)ok.push(x);}const kn=knots(Float32Array.from(ok));
  for(let d=0;d<ND;d++){const r=rank(kn,V[d*NC+c]);R[d*NC+c]=r;Z[d*NC+c]=r===r?ninv(Math.min(.996,Math.max(.004,r))):NaN;}}
// ---- correlation + principal components (pairwise complete) ----
const CR=new Float32Array(NC*NC);
for(let a=0;a<NC;a++)for(let b=a;b<NC;b++){let s=0,sa=0,sb=0;for(let d=0;d<ND;d++){const x=Z[d*NC+a],y=Z[d*NC+b];if(x===x&&y===y){s+=x*y;sa+=x*x;sb+=y*y;}}const v=sa>0&&sb>0?s/Math.sqrt(sa*sb):+(a===b);CR[a*NC+b]=CR[b*NC+a]=v;}
const NPC=8,PCV=[],EIG=[];
for(let k=0;k<NPC;k++){let v=new Float64Array(NC).map((_,i)=>1+.3*Math.sin(i*(k+1)*1.7+k)),lam=0;
  for(let it=0;it<80;it++){const w=new Float64Array(NC);for(let i=0;i<NC;i++){let s=0;for(let j=0;j<NC;j++)s+=CR[i*NC+j]*v[j];w[i]=s;}
    for(const u of PCV){let q=0;for(let i=0;i<NC;i++)q+=w[i]*u[i];for(let i=0;i<NC;i++)w[i]-=q*u[i];}
    let nn=0;for(let i=0;i<NC;i++)nn+=w[i]*w[i];lam=Math.sqrt(nn);for(let i=0;i<NC;i++)w[i]/=lam||1;v=w;}
  let s=0,bi=0;for(let i=0;i<NC;i++){s+=v[i];if(Math.abs(v[i])>Math.abs(v[bi]))bi=i;}if(k===0?s<0:v[bi]<0)for(let i=0;i<NC;i++)v[i]=-v[i];
  PCV.push(v);EIG.push(lam);}
const PROJ=new Float32Array(ND*NPC),RES=new Float32Array(ND),MISS=new Uint8Array(ND);
for(let d=0;d<ND;d++){let tot=0,n=0;const p=new Float64Array(NPC);for(let c=0;c<NC;c++){const z=Z[d*NC+c];if(z!==z){MISS[d]++;continue;}n++;tot+=z*z;for(let k=0;k<NPC;k++)p[k]+=PCV[k][c]*z;}
  let cap=0;for(let k=0;k<NPC;k++){PROJ[d*NPC+k]=p[k];cap+=p[k]*p[k];}RES[d]=n?Math.max(0,tot-cap)/n:NaN;}
const U=new Float32Array(ND*3);for(let k=0;k<3;k++){const kn=knots(Float32Array.from(Array.from({length:ND},(_,d)=>PROJ[d*NPC+k])));for(let d=0;d<ND;d++)U[d*3+k]=rank(kn,PROJ[d*NPC+k]);}
const ANOM=new Float32Array(ND);{const ok=[];for(let d=0;d<ND;d++)if(RES[d]===RES[d])ok.push(RES[d]);const kn=knots(Float32Array.from(ok));for(let d=0;d<ND;d++)ANOM[d]=RES[d]===RES[d]?rank(kn,RES[d]):1;}
// ---- colour ----
function oklab(L,a,b){const l=(L+.3963377774*a+.2158037573*b)**3,m=(L-.1055613458*a-.0638541728*b)**3,s=(L-.0894841775*a-1.291485548*b)**3;
  const f=x=>{x=Math.max(0,Math.min(1,x));return Math.round(255*(x<=.0031308?12.92*x:1.055*x**(1/2.4)-.055));};
  return [f(4.0767416621*l-3.3077115913*m+.2309699292*s),f(-1.2684380046*l+2.6097574011*m-.3413193965*s),f(-.0041960863*l-.7034186147*m+1.707614701*s)];}
const rgb=a=>'rgb('+a.join(',')+')';
const DAYRGB=[],DAYCOL=[];for(let d=0;d<ND;d++){const c=oklab(.24+.68*U[d*3],.16*(U[d*3+1]*2-1),.16*(U[d*3+2]*2-1));DAYRGB.push(c);DAYCOL.push(rgb(c));}
const MAG=['#0a0614','#2b0f4c','#6b1d6e','#b3325f','#e8613a','#f9a23f','#fde7a0'].map(h=>[1,3,5].map(i=>parseInt(h.substr(i,2),16)));
const ramp=t=>{if(t!==t)return 'rgb(25,27,37)';const x=Math.max(0,Math.min(1,t))*(MAG.length-1),j=Math.min(MAG.length-2,Math.floor(x)),f=x-j;return 'rgb('+MAG[j].map((v,k)=>Math.round(v+(MAG[j+1][k]-v)*f)).join(',')+')';};
const RAMP=Array.from({length:256},(_,i)=>ramp(i/255));
const dateText=d=>{const mi=dMon[d];return DOW[dow(d)]+' '+(d-mStart[mi]+1)+' '+MON[mi%12]+' '+(Y0+Math.floor(mi/12));};
const nf=new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:1}),nf2=new Intl.NumberFormat('en',{maximumFractionDigits:2});
const fmt=x=>x!==x?'–':x<10?nf2.format(x):nf.format(x);
const FLAGTXT=['','no data','loaded twice','partial load','stuck sensor','spike'];
const name=c=>COLS[c].t+'.'+COLS[c].n;
// table-level mean rank per day
const TR_=new Float32Array(ND*NT);for(let d=0;d<ND;d++){const s=new Float32Array(NT),n=new Uint8Array(NT);for(let c=0;c<NC;c++){const r=R[d*NC+c];if(r===r){s[COLS[c].ti]+=r;n[COLS[c].ti]++;}}for(let t=0;t<NT;t++)TR_[d*NT+t]=n[t]?s[t]/n[t]:NaN;}
return {Y0,NY,ND,NM,mStart,mLen,dMon,yStart,MON,DOW,dow,HOL,TABLES,COLS,NC,NT,V,R,Z,flag,value,PCV,EIG,PROJ,NPC,U,ANOM,MISS,DAYRGB,DAYCOL,RAMP,ramp,oklab,rgb,dateText,fmt,FLAGTXT,name,TRK:TR_,hash};
})();
