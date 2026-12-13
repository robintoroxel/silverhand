// ===== raw values for 10 tables over 120 daily batches, profiled without knowing what any column means =====
// Every check infers its rule from the data itself (main type, typical shapes, main spelling, value range,
// key-like columns, inclusion between columns, date order) and measures how many values break it per batch.
const QUAL=(()=>{
const ND=120,T0=Date.UTC(2026,7,3),MS=864e5;// 3 Aug 2026 is a Monday
const MON=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'],DOW=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
const dow=d=>((d%7)+7)%7,ymd=d=>{const t=new Date(T0+d*MS);return [t.getUTCFullYear(),t.getUTCMonth(),t.getUTCDate()];};
const p2=n=>String(n).padStart(2,'0'),pad=(n,w)=>String(n).padStart(w,'0');
const iso=d=>{const [y,m,dd]=ymd(d);return y+'-'+p2(m+1)+'-'+p2(dd);},deDate=d=>{const [y,m,dd]=ymd(d);return p2(dd)+'.'+p2(m+1)+'.'+y;};
const dateTxt=d=>{const [y,m,dd]=ymd(d);return DOW[dow(d)]+' '+dd+' '+MON[m];},shortTxt=d=>{const [,m,dd]=ymd(d);return dd+' '+MON[m];};
let sd=2026121;const rnd=()=>(sd=sd*16807%2147483647)/2147483647,gau=()=>Math.sqrt(-2*Math.log(1-rnd()))*Math.cos(6.2832*rnd());
const pick=a=>a[Math.floor(rnd()*a.length)],ri=(a,b)=>a+Math.floor(rnd()*(b-a+1));
const wp=(a,w)=>{let x=rnd()*w.reduce((p,c)=>p+c,0);for(let i=0;i<a.length;i++){if((x-=w[i])<0)return a[i];}return a[a.length-1];};
const tsx=(d,h=ri(7,19),m=ri(0,59))=>iso(d)+' '+p2(Math.min(23,h))+':'+p2(m)+':'+p2(ri(0,59));
const money=x=>(Math.round(x*100)/100).toFixed(2),deMoney=x=>(Math.round(x*100)/100).toLocaleString('de-DE',{minimumFractionDigits:2,maximumFractionDigits:2});
const wk=d=>dow(d)<5,vol=(b,d,we)=>Math.max(0,Math.round(b*(wk(d)?1:we)*(1+.15*gau())));
const hex=n=>{let s='';for(let i=0;i<n;i++)s+='0123456789abcdef'[ri(0,15)];return s;};
const FIRST=['anna','jonas','lea','paul','mia','felix','emma','lukas','hannah','elias','sophie','noah','clara','ben','marie','tim','ayse','omar','julia','max'];
const LAST=['schmidt','meyer','weber','wagner','becker','hoffmann','schulz','koch','richter','klein','wolf','neumann','krause','yilmaz','nowak','petrov'];
const COMP=['Brandt','Nordlicht','Teuto','Weser','Lippe','Ravensberg','Senne','Holzwerk','Stahlbau','Kraftwerk','Lichtblick','Feldmann','Bergmann','Ostwind'];
const CITY=[['Bielefeld',30],['Gütersloh',12],['Herford',9],['Paderborn',11],['Minden',7],['Detmold',7],['Bünde',5],['Münster',10],['Osnabrück',9]];
const NOUN=['Kühlbox','Türdämpfer','Gartenschlauch','Akku-Bohrer','Größenadapter','Schraubensatz','Wäschekorb','Lötkolben','Fußmatte','Rasenmäher','Kabeltrommel','Wasserwaage','Spülbürste','Grillzange','Gießkanne'];
const ADJ=['robust','kompakt','groß','klein','grün','schwarz','verzinkt','faltbar','extra lang','für außen'];
const SUBJ=['Lieferung','Rechnung','Rücksendung','Passwort','Lieferadresse','Ersatzteil','Garantie','Bestellung'];
const SUBJ2=['kam beschädigt an und muss ersetzt werden','stimmt nicht mit dem Angebot überein','ist seit drei Wochen offen, bitte um Rückmeldung','wurde doppelt verschickt, bitte stornieren','fehlt komplett, Kunde wartet','lässt sich im Portal nicht ändern'];
const moji=s=>s.replace(/ä/g,'Ã¤').replace(/ö/g,'Ã¶').replace(/ü/g,'Ã¼').replace(/ß/g,'ÃŸ').replace(/Ä/g,'Ã„').replace(/Ö/g,'Ã–').replace(/Ü/g,'Ãœ');
// ---- tables ----
const T=[];
function table(n,cols){const t={n,ti:T.length,cols,V:cols.map(()=>Array.from({length:ND},()=>[])),N:new Int32Array(ND)};T.push(t);return t;}
const put=(t,d,row)=>{row.forEach((v,i)=>t.V[i][d].push(v));t.N[d]++;};
const ACC=table('crm_accounts',['account_id','company','city','country','segment','created_at','updated_at','vat_id','phone']);
const PRD=table('products',['sku','title','category','weight_kg','ean','active']);
const ORD=table('erp_orders',['order_id','account_id','order_date','ship_date','status','currency','net_amount','discount_pct','channel']);
const LIN=table('erp_order_lines',['line_id','order_id','sku','qty','unit_price','uom']);
const INV=table('erp_invoices',['invoice_no','order_id','invoice_date','due_date','amount','paid_flag']);
const PAY=table('payments_psp',['payment_id','invoice_no','amount','method','booked_at','fee']);
const TIC=table('support_tickets',['ticket_id','account_id','opened_at','closed_at','priority','subject','agent']);
const MOV=table('warehouse_moves',['move_id','sku','from_bin','to_bin','qty','moved_at']);
const TSH=table('hr_timesheets',['entry_id','employee','work_date','hours','project','comment']);
const SIG=table('web_signups',['signup_id','email','country','signup_ts','utm_source','referrer']);
// ---- what really happened (for the page text; the checks never read this) ----
const LOG=[
 [ACC,'city',70,119,'New CRM import writes city names in lower case'],[ACC,'updated_at',90,92,'Bulk update with a wrong clock'],
 [PRD,'title',40,119,'Snapshot export switched encoding'],[PRD,'ean',75,119,'Spreadsheet round trip drops leading zeros'],[PRD,'weight_kg',105,119,'Weights now sent in grams'],
 [ORD,'order_id',30,30,'Batch loaded twice'],[ORD,'order_date',45,52,'Loader on German locale'],[ORD,'net_amount',45,52,'Loader on German locale'],[ORD,'ship_date',80,85,'Time zone bug'],
 [LIN,'order_id',60,62,'Lines arrive before their orders'],[INV,'amount',95,100,'Placeholder 9999 for unknown amounts'],
 [PAY,'booked_at',20,21,'Booking time missing'],[PAY,'payment_id',21,21,'Partial load'],[PAY,'amount',88,119,'Provider switched to cents'],
 [TIC,'subject',55,119,'Field shortened to 40 characters'],[TIC,'priority',100,119,'New priority P0 introduced'],
 [MOV,'move_id',66,67,'Failed load, caught up next day'],[TSH,'hours',10,14,'Decimal comma in a new form'],
 [SIG,'email',30,35,'Form adds a trailing space'],[SIG,'signup_ts',77,77,'Server clock a year ahead']];
// ---- generate ----
const cnt={acc:0,ord:0,lin:0,inv:0,tic:0,mov:0,ts:0,sig:0,sku:0},accIds=[],ordByDay=[],invByDay=[],products=[];
const newProduct=()=>{const ean=(rnd()<.12?'0':String(ri(1,9)))+pad(ri(0,99999999999),11)+ri(0,9);
  return {sku:'SK-'+pad(++cnt.sku,5),title:pick(NOUN)+' '+pick(ADJ)+(rnd()<.4?', '+ri(2,50)+' Stück':''),cat:wp(['tools','garden','kitchen','outdoor','Garden','household'],[30,25,15,15,1,14]),w:Math.exp(.3+1.1*gau()),ean,active:wp(['true','false','TRUE'],[88,11,1])};};
for(let i=0;i<300;i++)products.push(newProduct());
const EMP=Array.from({length:24},()=>pick(FIRST)[0].toUpperCase()+'. '+pick(LAST).replace(/^./,c=>c.toUpperCase()));
for(let d=0;d<ND;d++){
  // crm_accounts: big initial load, then a few new accounts a day
  const na=d===0?1200:vol(8,d,.2);
  for(let i=0;i<na;i++){const id='A-'+pad(++cnt.acc,6);accIds.push(id);
    let city=wp(CITY.map(c=>c[0]),CITY.map(c=>c[1]));const x=rnd();
    if(d>=70&&x<.3)city=city.toLowerCase();else if(x<.006)city+=' ';else if(x<.01)city=city.toUpperCase();
    const c0=d===0?-ri(30,2500):d,up=d===0?c0+ri(0,-c0):d,bad=d>=90&&d<=92&&rnd()<.25;
    put(ACC,d,[id,pick(COMP)+' '+wp(['GmbH','AG','KG','GmbH & Co. KG','e.K.'],[50,8,12,20,10]),city,wp(['DE','AT','CH','NL','Germany'],[86,6,5,2,1]),wp(['A','B','C'],[25,45,30]),
      iso(c0),iso(bad?c0-ri(1,30):up),rnd()<.3?'DE'+pad(ri(0,999999999),9):null,rnd()<.05?null:rnd()<.72?'+49 '+ri(200,999)+' '+ri(100000,999999):'0'+ri(200,999)+'/'+ri(100000,999999)]);}
  // products: full daily snapshot
  if(d&&rnd()<.3)products.push(newProduct());
  for(const p of products)put(PRD,d,[p.sku,d>=40?moji(p.title):p.title,p.cat,d>=105?String(Math.round(p.w*1000)):p.w.toFixed(3),d>=75?p.ean.replace(/^0/,''):p.ean,p.active]);
  // erp_orders (batch 30 loaded twice)
  const no=vol(55,d,.25),ids=[],rows=[];
  for(let i=0;i<no;i++){const id='SO-'+pad(++cnt.ord,7);ids.push(id);const od=d-ri(0,3),de=d>=45&&d<=52,f=de?deDate:iso;
    let sh=rnd()<.6?od+ri(0,d-od):null;if(sh!==null&&d>=80&&d<=85&&rnd()<.4)sh=od-1;const amt=Math.exp(5.6+.7*gau());
    rows.push([id,pick(accIds),f(od),sh===null?null:f(sh),wp(['open','shipped','cancelled','returned','Shipped'],[30,55,8,6,1]),wp(['EUR','CHF','eur'],[96,3,1]),
      de?deMoney(amt):money(amt),wp(['0','5','10','2.5','15'],[60,15,12,8,5]),wp(['web','phone','edi','field'],[50,20,20,10])]);}
  rows.forEach(r=>put(ORD,d,r));if(d===30)rows.forEach(r=>put(ORD,d,r.slice()));ordByDay[d]=ids;
  // erp_order_lines
  for(const oid of ids){const k=ri(1,5);for(let j=0;j<k;j++){const orphan=d>=60&&d<=62&&rnd()<.35;
    put(LIN,d,['L-'+pad(++cnt.lin,8),orphan?'SO-'+pad(cnt.ord+ri(1,60),7):oid,pick(products).sku,wp(['1','2','3','5','10','12','20'],[40,20,10,10,10,5,5]),money(Math.exp(3+.9*gau())),wp(['pcs','kg','m','PCS','Stk'],[85,6,6,2,1])]);}}
  // erp_invoices for orders of two days ago
  invByDay[d]=[];
  for(const oid of (ordByDay[d-2]||[])){if(rnd()<.05)continue;const no='INV-26-'+pad(++cnt.inv,6),a=Math.exp(5.7+.7*gau()),ph=rnd()<(d>=95&&d<=100?.12:.005);
    put(INV,d,[no,oid,iso(d),iso(d+wp([14,30],[60,40])),ph?'9999':money(a),wp(['N','Y','y'],[80,19,1])]);invByDay[d].push([no,a]);}
  // payments_psp for invoices of five days ago (batch 21 partial, booking time missing 20–21)
  for(const [no,a] of (invByDay[d-5]||[])){if(rnd()>(d===21?.25:.8))continue;
    put(PAY,d,['pay_'+hex(12),no,d>=88?String(Math.round(a*100)):money(a),wp(['card','sepa','paypal','transfer'],[35,30,20,15]),d===20||d===21?null:tsx(d),money(.25+a*.014)]);}
  // support_tickets
  const nt=vol(28,d,.3);
  for(let i=0;i<nt;i++){const oh=ri(7,18),s=pick(SUBJ)+': '+pick(SUBJ2)+(rnd()<.5?' ('+pick(['dringend','Rückruf erbeten','Kunde verärgert','siehe Anhang'])+')':'');
    put(TIC,d,['T-'+pad(++cnt.tic,6),pick(accIds),tsx(d,oh),rnd()<.55?tsx(d,oh+ri(1,4)):null,d>=100&&rnd()<.12?'P0':wp(['P1','P2','P3','P4'],[5,20,45,30]),d>=55?s.slice(0,40):s,
      wp(['M. Krüger','S. Yilmaz','J. Becker','T. Nowak','A. Petrov','m.krüger'],[22,22,20,18,16,2])]);}
  // warehouse_moves (no rows on day 66, double on 67)
  const nm=d===66?0:vol(80,d,.5)*(d===67?2:1),bin=()=>rnd()<.02?'ABCDEF'[ri(0,5)]+ri(1,9)+'-'+ri(1,9):'ABCDEF'[ri(0,5)]+'-'+p2(ri(1,40))+'-'+p2(ri(1,12));
  for(let i=0;i<nm;i++)put(MOV,d,['MV'+pad(++cnt.mov,8),pick(products).sku,bin(),bin(),rnd()<.002?'99999':String(wp([1,2,4,6,10,12,24,48],[20,15,15,10,15,10,10,5])),tsx(d,ri(5,22))]);
  // hr_timesheets: weekdays only
  const nh=wk(d)?vol(40,d,0):0;
  for(let i=0;i<nh;i++){let h=wp(['8','8.5','7.5','6','4','10'],[50,12,15,8,8,7]);if(d>=10&&d<=14&&rnd()<.3)h=h.includes('.')?h.replace('.',','):h+',0';
    put(TSH,d,['TS-'+pad(++cnt.ts,7),pick(EMP),iso(d-(rnd()<.2?1:0)),h,'PRJ-'+pad(ri(1,60),4),rnd()<.1?pick(['Workshop beim Kunden','Fahrtzeit','Schulung','Krankheitsvertretung','Inventur']):null]);}
  // web_signups
  const ns=vol(50,d,.7);
  for(let i=0;i<ns;i++){let e=pick(FIRST)+'.'+pick(LAST)+(rnd()<.3?ri(1,99):'')+'@'+wp(['gmx.de','web.de','gmail.com','t-online.de','posteo.de'],[25,25,30,12,8]);
    if(d>=30&&d<=35&&rnd()<.4)e+=' ';if(rnd()<.012)e=wp(['n/a','-',''],[2,1,1]);
    put(SIG,d,['U'+pad(++cnt.sig,7),e,wp(['DE','AT','CH','NL','PL'],[70,10,10,5,5]),d===77&&rnd()<.3?tsx(d+365):tsx(d,ri(0,23)),
      wp(['google','Google','GOOGLE','newsletter','Newsletter','linkedin','LinkedIn','(direct)',''],[30,8,2,15,3,10,4,25,3]),rnd()<.15?'https://'+pick(['heise.de','t3n.de','reddit.com','xing.com'])+'/'+hex(6):null]);}
}
// ================= profiling =================
const CK=['null','hidden','type','shape','hygiene','variants','new','outlier','drift','trunc','dup','orphan','time'];
const CKN=['True nulls','Disguised nulls','Mixed types','Rare shapes','Text hygiene','Spelling variants','New values','Outliers','Distribution shift','Truncation','Duplicate keys','Orphan references','Time order'];
const FAM=[0,0,1,1,2,2,3,3,3,1,4,4,5],FN=['Completeness','Format','Text','Values','Keys','Time'],FC=['#ffb020','#ff5d8f','#b78cff','#5ee0ff','#ff3b5c','#9fe07a'];
const NCK=CK.length;
const HID=new Set(['','null','n/a','na','-','?','none','unknown','0000-00-00','1900-01-01','9999','-1','xxx','#n/a','nan','tbd']);
const kind=v=>v==null?0:HID.has(v.trim().toLowerCase())?1:2;
const SHC=new Map();
const shape=v=>{let s=SHC.get(v);if(s===undefined){s=v.replace(/[A-ZÄÖÜ]+/g,'A').replace(/[a-zäöüß]+/g,'a').replace(/\d+/g,m=>m.length>6?'9{'+m.length+'}':'9'.repeat(m.length));if(SHC.size<300000)SHC.set(v,s);}return s;};
const typ=v=>/^[-+]?\d+(\.\d+)?$/.test(v)?'num':/^[-+]?\d{1,3}(\.\d{3})*,\d+$|^[-+]?\d+,\d+$/.test(v)?'german number':/^\d{4}-\d\d-\d\d$/.test(v)?'date':/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d/.test(v)?'timestamp':/^\d\d\.\d\d\.\d{4}$/.test(v)?'german date':/^(true|false|y|n|yes|no)$/i.test(v)?'flag':'text';
const HYG=/^\s|\s$|\s\s|[\u0000-\u001f\u200b\ufeff]|Ã.|Â|\ufffd/;
const key=v=>v.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[\s._\-\/]/g,'')||v;
const dayNum=v=>{const t=typ(v);let ms;if(t==='date'||t==='timestamp'){ms=Date.UTC(+v.slice(0,4),+v.slice(5,7)-1,+v.slice(8,10));if(t==='timestamp')ms+=(+v.slice(11,13)*60+ +v.slice(14,16))*6e4;}
  else if(t==='german date')ms=Date.UTC(+v.slice(6,10),+v.slice(3,5)-1,+v.slice(0,2));else return NaN;return (ms-T0)/MS;};
const med=a=>{if(!a.length)return NaN;const s=Float64Array.from(a).sort(),m=s.length>>1;return s.length%2?s[m]:(s[m-1]+s[m])/2;};
const C=[];
const firstSeen=c=>{if(c._fs)return c._fs;const m=new Map();for(let d=0;d<ND;d++)for(const v of c.V[d])if(kind(v)===2&&!m.has(v))m.set(v,d);return c._fs=m;};
for(const t of T)t.cols.forEach((n,ci)=>C.push({t,ti:t.ti,ci,n,full:t.n+'.'+n,V:t.V[ci]}));
for(const c of C){
  const tc=new Map(),lens=new Map(),keys=new Map(),raw=new Map(),uniq=[];let nv=0,nn=0,nh=0,nr=0;
  c.SH=[];c.NUL=new Int32Array(ND);c.HIDN=new Int32Array(ND);
  for(let d=0;d<ND;d++){const sh=new Map(),seen=new Set();let k=0;
    for(const v of c.V[d]){nr++;const kd=kind(v);if(kd===0){nn++;c.NUL[d]++;continue;}if(kd===1){nh++;c.HIDN[d]++;continue;}
      nv++;k++;seen.add(v);const ty=typ(v);tc.set(ty,(tc.get(ty)||0)+1);const s=shape(v);sh.set(s,(sh.get(s)||0)+1);lens.set(v.length,(lens.get(v.length)||0)+1);
      if(keys.size<=60){const kk=key(v);keys.set(kk,(keys.get(kk)||0)+1);}if(raw.size<=120)raw.set(v,(raw.get(v)||0)+1);}
    c.SH.push(sh);if(k>=5)uniq.push(seen.size/k);}
  c.nv=nv;c.nn=nn;c.nh=nh;c.nr=nr;c.maj=[...tc].sort((a,b)=>b[1]-a[1])[0]?.[0]||'text';
  // typical shapes: median daily share of at least 5%
  const allS=new Map();c.SH.forEach(m=>m.forEach((n,s)=>allS.set(s,(allS.get(s)||0)+n)));
  c.shapes=[...allS].sort((a,b)=>b[1]-a[1]);c.typical=new Set();
  for(const [s] of c.shapes){const sh=[];c.SH.forEach(m=>{let t=0;m.forEach(n=>t+=n);if(t>=5)sh.push((m.get(s)||0)/t);});if(med(sh)>=.05)c.typical.add(s);}
  c.fixed=nv>0&&Math.max(...lens.values())/nv>=.9;
  c.cat=keys.size<=40&&raw.size<=80&&nv>0;
  c.distinct=raw.size>120?null:raw.size;c.uniq=med(uniq);
  const REF=21,refVals=[];for(let d=0;d<REF;d++)for(const v of c.V[d])if(kind(v)===2)refVals.push(v);
  c.refMax=refVals.reduce((p,v)=>Math.max(p,v.length),0);
  {let cov=0;for(const v of refVals)if(c.typical.has(shape(v)))cov++;c.shapeStable=refVals.length>0&&cov/refVals.length>=.8;}
  if(c.cat){c.canon=new Map();const kb=new Map();for(const [v,n] of raw){const kk=key(v),b=kb.get(kk);if(!b||n>b[1])kb.set(kk,[v,n]);}kb.forEach(([v],kk)=>c.canon.set(kk,v));
    c.first=new Set();for(let d=0;d<14;d++)for(const v of c.V[d])if(kind(v)===2)c.first.add(key(v));
    c.dist=new Map();for(const v of refVals){const kk=key(v);c.dist.set(kk,(c.dist.get(kk)||0)+1/refVals.length);}
    c.top=[...raw].sort((a,b)=>b[1]-a[1]).slice(0,3);}
  if(c.maj==='num'){const xs=refVals.filter(v=>typ(v)==='num').map(Number);c.med=med(xs);
    let mad=med(xs.map(x=>Math.abs(x-c.med)));if(!(mad>0))mad=xs.reduce((p,x)=>p+Math.abs(x-c.med),0)/xs.length/1.4826*1.2;c.sc=1.4826*mad||1;}
  c.dateLike=['date','timestamp','german date'].includes(c.maj);
  c.keyLike=!c.cat&&c.uniq>=.99&&(firstSeen(c).size>=.95*nv||med(c.V.map(a=>a.length))>=.8*firstSeen(c).size)&&!['num','date','timestamp','german date','german number'].includes(c.maj)&&nv>=100;
  c.shapeDist=new Map();for(const v of refVals){const s=c.typical.has(shape(v))?shape(v):'other';c.shapeDist.set(s,(c.shapeDist.get(s)||0)+1/refVals.length);}
}
// inclusion between columns: values of X that first appeared in key column K no later than in X
for(const x of C){if(x.cat||['num','date','timestamp','german date','german number'].includes(x.maj))continue;const fx=firstSeen(x);if(fx.size<20)continue;let best=null;
  for(const k of C){if(!k.keyLike||k.ti===x.ti)continue;const fk=firstSeen(k);let hit=0;fx.forEach((d,v)=>{const e=fk.get(v);if(e!==undefined&&e<=d)hit++;});const sh=hit/fx.size;if(sh>=.9&&(!best||sh>best[1]))best=[k,sh];}
  if(best){x.link=best[0];x.linkShare=best[1];}}
// order rules between date-like columns of one table, and "never after the batch date" rules
for(const t of T){const cs=C.filter(c=>c.ti===t.ti&&c.dateLike);
  for(const b of cs){b.rules=[];for(const a of cs){if(a===b)continue;let le=0,lt=0,tot=0;
    for(let d=0;d<ND;d++){const A=a.V[d],B=b.V[d];for(let i=0;i<A.length;i++){if(kind(A[i])!==2||kind(B[i])!==2)continue;const x=dayNum(A[i]),y=dayNum(B[i]);if(x!==x||y!==y)continue;tot++;if(x<=y)le++;if(x<y)lt++;}}
    if(tot>=50&&le/tot>=.97&&lt/tot>=.05)b.rules.push(a);}
    let fut=0,n=0;for(let d=0;d<ND;d++)for(const v of b.V[d]){if(kind(v)!==2)continue;const x=dayNum(v);if(x!==x)continue;n++;if(x>d+1)fut++;}b.future=n>0&&fut/n<.02;}}
// ---- per-check predicates and rates ----
for(const c of C){c.app=[1,1,1,c.shapeStable?1:0,1,c.cat?1:0,c.cat?1:0,c.maj==='num'?1:0,1,!c.fixed&&c.maj==='text'&&!c.cat&&c.refMax>=12?1:0,c.keyLike?1:0,c.link?1:0,c.dateLike&&(c.rules.length||c.future)?1:0];}
function pred(c,k,d){
  switch(k){
    case 0:return v=>v==null;
    case 1:return v=>kind(v)===1;
    case 2:return v=>typ(v)!==c.maj;
    case 3:return v=>!c.typical.has(shape(v));
    case 4:return v=>HYG.test(v);
    case 5:return v=>v!==c.canon.get(key(v));
    case 6:return v=>!c.first.has(key(v));
    case 7:return v=>typ(v)==='num'&&Math.abs(+v-c.med)/c.sc>10;
    case 10:{const s=new Set();return v=>{if(s.has(v))return true;s.add(v);return false;};}
    case 11:{const fk=firstSeen(c.link);return v=>!(fk.get(v)<=d);}
    case 12:return (v,i)=>{const x=dayNum(v);if(x!==x)return false;if(c.future&&x>d+1)return true;for(const a of c.rules){const w=a.V[d][i];if(kind(w)===2){const y=dayNum(w);if(y===y&&y>x)return true;}}return false;};
  }return null;}
function drift(c,d){const arr=c.V[d].filter(v=>kind(v)===2);if(arr.length<5)return NaN;
  if(c.maj==='num'){const xs=arr.filter(v=>typ(v)==='num').map(Number);if(xs.length<5)return NaN;return Math.min(1,Math.abs(med(xs)-c.med)/c.sc/6);}
  const ref=c.cat?c.dist:c.shapeDist,m=new Map();for(const v of arr){const kk=c.cat?key(v):c.typical.has(shape(v))?shape(v):'other';m.set(kk,(m.get(kk)||0)+1/arr.length);}
  let tv=0;new Set([...ref.keys(),...m.keys()]).forEach(kk=>tv+=Math.abs((ref.get(kk)||0)-(m.get(kk)||0)));return tv/2;}
function truncInfo(c,d){const arr=c.V[d].filter(v=>kind(v)===2);if(arr.length<5)return null;let L=0;for(const v of arr)L=Math.max(L,v.length);
  const at=arr.filter(v=>v.length===L),below=arr.filter(v=>v.length===L-1).length;return at.length>=8&&new Set(at).size>=3&&at.length>=3*below&&at.length>=.3*arr.length&&L<c.refMax?{L,at,n:arr.length}:null;}
function rate(c,k,d){const arr=c.V[d],n=arr.length;if(!n||!c.app[k])return NaN;
  if(k<2){const p=pred(c,k,d);let m=0;for(const v of arr)if(p(v))m++;return m/n;}
  if(k===8)return drift(c,d);if(k===9){const t=truncInfo(c,d);return t?t.at.length/t.n:(arr.some(v=>kind(v)===2)?0:NaN);}
  const p=pred(c,k,d);let m=0,nv=0;for(let i=0;i<n;i++){const v=arr[i];if(kind(v)!==2)continue;nv++;if(p(v,i))m++;}return nv?m/nv:NaN;}
function offenders(c,k,d,max=8){const arr=c.V[d];
  if(k===8){if(c.maj==='num'){const xs=arr.filter(v=>kind(v)===2&&typ(v)==='num').map(Number);return [['median this batch',String(Math.round(med(xs)*100)/100)],['usual median',String(Math.round(c.med*100)/100)]];}
    const m=new Map();for(const v of arr)if(kind(v)===2){const kk=c.cat?(c.canon.get(key(v))||v):shape(v);m.set(kk,(m.get(kk)||0)+1);}return [...m].sort((a,b)=>b[1]-a[1]).slice(0,max).map(([v,n])=>[v,n+' ('+Math.round(100*n/arr.length)+'%)']);}
  if(k===9){const t=truncInfo(c,d);if(!t)return [];const m=new Map();t.at.forEach(v=>m.set(v,(m.get(v)||0)+1));return [...m].slice(0,max).map(([v,n])=>[v,t.L+' chars']);}
  const p=pred(c,k,d);if(!p)return [];const m=new Map();
  arr.forEach((v,i)=>{if(k>=2&&kind(v)!==2)return;if(p(v,i))m.set(v===null?'(null)':v,(m.get(v===null?'(null)':v)||0)+1);});return [...m].sort((a,b)=>b[1]-a[1]).slice(0,max).map(([v,n])=>[v,'×'+n]);}
const R=C.map(c=>{const a=new Float32Array(NCK*ND);for(let k=0;k<NCK;k++)for(let d=0;d<ND;d++)a[k*ND+d]=rate(c,k,d);return a;});
const q25=v=>{const s=Float64Array.from(v).sort();return s.length?s[Math.floor((s.length-1)*.25)]:NaN;};
const BASE=[],SPREAD=[];
R.forEach(a=>{const b=new Float32Array(NCK),sp=new Float32Array(NCK);for(let k=0;k<NCK;k++){const v=[];for(let d=0;d<ND;d++){const x=a[k*ND+d];if(x===x)v.push(x);}
  b[k]=v.length?q25(v):NaN;const m=med(v);sp[k]=v.length?med(v.map(x=>Math.abs(x-m))):0;}BASE.push(b);SPREAD.push(sp);});
const SEV=R.map((a,ci)=>{const c=C[ci],s=new Float32Array(NCK*ND);for(let k=0;k<NCK;k++)for(let d=0;d<ND;d++){const r=a[k*ND+d],b=BASE[ci][k],e=r-b;
  const n=k<2?c.V[d].length:c.V[d].length-c.NUL[d]-c.HIDN[d];let ok=r===r&&n>=5&&e>.03&&e>4*SPREAD[ci][k];
  if(ok&&k!==8)ok=r*n>=3&&e/Math.sqrt(Math.max(b,.02)*(1-Math.min(b,.98))/n)>=4;if(ok&&k===8)ok=e>Math.max(.1,1.2/Math.sqrt(n),6*SPREAD[ci][k]);
  s[k*ND+d]=ok?Math.min(1,.3+2.2*e):0;}return s;});
// table volume against the median of the last four same weekdays
const VOL=T.map(t=>{const e=new Float32Array(ND),cls=new Uint8Array(ND);// 1 no rows, 2 partial, 3 much more
  for(let d=0;d<ND;d++){const p=[];for(let w=1;w<=4;w++)if(d-7*w>=0)p.push(t.N[d-7*w]);e[d]=p.length?med(p):NaN;if(p.length<2)continue;
    const n=t.N[d],x=e[d],sd=3.5*Math.sqrt(Math.max(1,x));cls[d]=x>=3&&n===0?1:n<.6*x&&n<x-sd?2:n>1.7*Math.max(1,x)&&n>x+sd?3:0;}return {e,cls};});
const VOLN=['','no rows','partial load','far more rows than usual'];
// findings: runs of flagged batches per column and check
const FIND=[];
C.forEach((c,ci)=>{for(let k=0;k<NCK;k++){let a=-1,b=-1,pk=0,sum=0;const flush=()=>{if(a>=0)FIND.push({ci,k,a,b,peak:pk,sum,id:c.full+'|'+CK[k]+'|'+a});a=-1;pk=0;sum=0;};
  for(let d=0;d<ND;d++){const s=SEV[ci][k*ND+d];if(s>0){if(a<0||d-b>4){flush();a=d;}b=d;pk=Math.max(pk,R[ci][k*ND+d]-BASE[ci][k]);sum+=s;}}flush();}});
T.forEach((t,ti)=>{for(let d=0;d<ND;d++)if(VOL[ti].cls[d])FIND.push({ti,k:-1,a:d,b:d,peak:1,sum:3,id:t.n+'|volume|'+d});});
FIND.sort((p,q)=>q.sum-p.sum);
// semantics-free fix proposals for the control schema
function proposal(c,k,d){const o=offenders(c,k,d,3).map(x=>x[0]);const q=v=>JSON.stringify(v);
  switch(k){case 1:return c.n+': treat '+o.map(q).join(', ')+' as null';
    case 2:return c.n+': parse '+(typ(o[0]||'')||'other')+' values as '+c.maj;
    case 3:return c.n+': review shape '+q(shape(o[0]||''))+' (usual: '+[...c.typical].slice(0,2).map(q).join(', ')+')';
    case 4:return c.n+': trim whitespace'+(o.some(v=>/Ã|Â/.test(v))?', repair UTF-8 decoded as Latin-1':'');
    case 5:return c.n+': map '+o.map(v=>q(v)+' → '+q(c.canon.get(key(v)))).join(', ');
    case 6:return c.n+': accept or map new value '+q(o[0]);
    case 7:case 8:return c.maj==='num'?c.n+': check the scale; median moved from '+Math.round(c.med*100)/100+' to '+offenders(c,8,d)[0][1]:c.n+': review the changed value mix';
    case 9:return c.n+': widen the field; values cut at '+(truncInfo(c,d)||{L:'?'}).L+' characters';
    case 10:return c.t.n+': deduplicate on '+c.n;
    case 11:return c.n+': hold rows until '+c.link.full+' has them';
    case 12:return c.n+': enforce '+(c.rules.length?c.rules.map(a=>c.n+' ≥ '+a.n).join(', '):'')+(c.future?(c.rules.length?' and ':'')+'not after the batch date':'');
    default:return c.n+': no fix needed for nulls; watch the rate';}}
return {ND,T,C,SPREAD,CK,CKN,FAM,FN,FC,NCK,R,BASE,SEV,VOL,VOLN,FIND,LOG,dateTxt,shortTxt,dow,ymd,MON,DOW,offenders,proposal,kind,shape,typ,key,iso};
})();
