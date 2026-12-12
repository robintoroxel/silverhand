// ===== shared bits for the data sculptures =====
const SC=(()=>{
const R=ROWS,NT=R.NT,NW=Math.ceil(R.ND/7);
const RNG=R.X.map(A=>{const v=[];for(let i=0;i<A.length;i++)if(A[i]===A[i]&&A[i]>0)v.push(A[i]);v.sort((a,b)=>a-b);return v.length?[Math.log1p(v[Math.floor(v.length*.02)]),Math.log1p(v[Math.floor(v.length*.995)])]:[0,1];});
const volT=(t,x)=>{const [lo,hi]=RNG[t];return Math.max(0,Math.min(1,(Math.log1p(x)-lo)/(hi-lo||1)));};
const PRI=[0,6,3,4,2,1,0,5,0];
const sevTD=(t,d)=>{const p=R.PAT[t][d];return p&&p!==6?Math.min(8,Math.max(.5,Math.abs(R.Z[t][d])-2.5)):0;};
// weekly aggregates per table: mean volume (0..1, NaN if not live), mean deviation, summed severity, worst pattern, worst day
const WV=new Float32Array(NT*NW).fill(NaN),WD=new Float32Array(NT*NW),WS=new Float32Array(NT*NW),WP=new Uint8Array(NT*NW),WX=new Int32Array(NT*NW).fill(-1);
for(let t=0;t<NT;t++)for(let w=0;w<NW;w++){let v=0,n=0,dv=0,s=0,p=0,bx=-1,bs=0;
  for(let d=w*7;d<Math.min(R.ND,w*7+7);d++){const x=R.X[t][d];if(x!==x)continue;
    // weekly and monthly tables: only their load days count for volume
    if(R.T[t].cad==='daily'||x>0){v+=volT(t,x);n++;}const z=R.DEV[t][d];if(z===z)dv+=z;const sv=sevTD(t,d);s+=sv;const pp=R.PAT[t][d];if(sv>0&&PRI[pp]>PRI[p])p=pp;if(sv>bs){bs=sv;bx=d;}}
  const i=t*NW+w;if(n)WV[i]=v/n;WD[i]=dv/7;WS[i]=s;WP[i]=p;WX[i]=bx;}
const weekTxt=w=>{const d=Math.min(R.ND-1,w*7);return 'Week of '+R.dateTxt(d).replace(/^\w+ /,'');};
function setup(canvas,opts){
  const renderer=new THREE.WebGLRenderer({canvas,antialias:true});renderer.setClearColor(opts.bg||0x000000);
  const scene=new THREE.Scene();scene.fog=opts.fog?new THREE.Fog(opts.bg||0,opts.fog[0],opts.fog[1]):null;
  const cam=new THREE.PerspectiveCamera(opts.fov||38,1,.1,5000),ctl=new THREE.OrbitControls(cam,canvas);ctl.enableDamping=true;ctl.dampingFactor=.08;ctl.screenSpacePanning=true;ctl.autoRotateSpeed=.6;
  const hemi=new THREE.HemisphereLight(0xe8ecff,0x221018,.7);scene.add(hemi);
  const key=new THREE.DirectionalLight(0xfff0dc,1.05);key.position.set(-60,90,70);scene.add(key);
  const rim=new THREE.DirectionalLight(0x6fa8ff,.45);rim.position.set(80,20,-90);scene.add(rim);
  const resize=()=>{const w=innerWidth,h=innerHeight;renderer.setPixelRatio(Math.min(2,devicePixelRatio||1));renderer.setSize(w,h,false);cam.aspect=w/h;cam.setViewOffset(w,h,w>900?-180:0,0,w,h);cam.updateProjectionMatrix();};
  addEventListener('resize',resize);resize();
  const frames=[];(function loop(){requestAnimationFrame(loop);ctl.update();frames.forEach(f=>f());renderer.render(scene,cam);})();
  return {renderer,scene,cam,ctl,onFrame:f=>frames.push(f)};}
const patCol=(p,t)=>{const c=hex3(R.PC[p]),b=[.2,.2,.24],f=.45+.55*Math.min(1,t);return b.map((v,i)=>v+(c[i]-v)*f);};
return {R,NT,NW,WV,WD,WS,WP,WX,volT,sevTD,weekTxt,setup,patCol,PRI};
})();
