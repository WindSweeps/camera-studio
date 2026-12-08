import {unzipSync,strFromU8} from '../vendor/examples/jsm/libs/fflate.module.js';
import {setupLayout,showPanel} from '../layout.js';
import {CadView,fromStepMm,toStepMm} from './model.js';
import {locateSpot} from './spot.js';

const $=s=>document.querySelector(s);
const local=['localhost','127.0.0.1','[::1]'].includes(location.hostname);
const fmt=n=>Number(n.toFixed(2));
let cad, manifest, metadata, views, active, key, pending, picking=false, worker, solving=false;
let photoUrls=[], loadIndex=0;
let zoom=1,offsetX=0,offsetY=0;
const current=()=>views[active.id];
const message=(s,error=false)=>{const el=$('#case-status');el.textContent=s;el.classList.toggle('error',error);};
const keep=()=>localStorage.setItem(key,JSON.stringify(views));
const fresh=()=>({points:[],fov:null,solution:null,overlay:null,mode:'none',opacity:52});

async function localPackage(file) {
  const db=await new Promise((resolve,reject)=>{
    const req=indexedDB.open('iontrap.case:'+location.pathname,1);
    req.onupgradeneeded=()=>req.result.createObjectStore('files');
    req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
  });
  try{
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction('files',file?'readwrite':'readonly');
      const store=tx.objectStore('files'),req=file?store.put(file,'current'):store.get('current');
      tx.oncomplete=()=>resolve(req.result);tx.onabort=()=>reject(tx.error);
    });
  }finally{db.close();}
}

function packageReader(bytes) {
  const files=unzipSync(new Uint8Array(bytes),{filter:f=>/^(case\.json|cad-metadata\.json|iontrap\.glb|photos\/[ab]\.jpeg)$/.test(f.name)});
  return async path=>{
    const data=files[path];
    if(!data) throw new Error('案例包缺少 '+path);
    return data;
  };
}

async function openCase(read) {
  const version=++loadIndex;
  message('正在读取装配模型与实拍照片…');
  const spec=JSON.parse(strFromU8(await read('case.json')));
  if (spec.photos?.length!==2 || spec.photos[0].id===spec.photos[1].id) throw new Error('案例需要两张具有不同编号的照片。');
  const [glb,meta,...photos]=await Promise.all([read(spec.model),read(spec.metadata),...spec.photos.map(p=>read(p.file))]);
  if (version!==loadIndex) return;
  const cadMeta=JSON.parse(strFromU8(meta));
  const digest=async data=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),x=>x.toString(16).padStart(2,'0')).join('');
  const hash=(await Promise.all([glb,...photos].map(digest))).join('-');
  const model=await cad.load(glb.buffer.slice(glb.byteOffset,glb.byteOffset+glb.byteLength),cadMeta);
  if(version!==loadIndex) return;
  photoUrls.forEach(url=>URL.revokeObjectURL(url));
  photoUrls=photos.map(p=>URL.createObjectURL(new Blob([p],{type:'image/jpeg'})));
  manifest=spec; metadata=cadMeta; key='iontrap.registration.v1:'+hash;
  views=JSON.parse(localStorage.getItem(key)||'{}');
  for(const p of spec.photos) views[p.id] ??= fresh();
  $('#cad-empty').hidden=true;
  $('#model-info').textContent='STEP 装配 '+cadMeta.cadBoundsMm.size.map(fmt).join(' × ')+' mm · '+model.parts.length+' 个零件实例';
  $('#part').replaceChildren(new Option('完整装配',''),...model.parts.map(p=>new Option(p.label,p.id)));
  $('#glass').checked=true;$('#glass').disabled=false;$('#part-tools').hidden=false;
  $('#export-case').disabled=false;$('#case-inspector').hidden=false;
  $('#photo-tabs').replaceChildren(...spec.photos.map(photo=>{
    const b=document.createElement('button'); b.textContent=photo.name; b.dataset.id=photo.id;
    b.onclick=()=>selectPhoto(photo);return b;
  }));
  selectPhoto(spec.photos[0]);
  message('模型和两张原照已载入。可旋转装配，或选择同一处实物细节进行配准。');
}

function selectPhoto(p) {
  active=p;pending=null;picking=false;zoom=1;offsetX=offsetY=0;
  $('#photo').src=photoUrls[manifest.photos.indexOf(p)];$('#photo').alt=p.name+'原照';
  $('#image-plane').hidden=false;$('#photo-zoom').hidden=false;
  for(const b of $('#photo-tabs').children) b.setAttribute('aria-pressed',String(b.dataset.id===p.id));
  $('#physical').textContent=[p.width+' × '+p.height+' px',p.note,
    '亮斑中心 ('+p.spot.map(fmt).join(', ')+') px'].filter(Boolean).join(' · ');
  $('#fov').value=current().fov??'';
  $('#alpha').value=current().opacity;$('#overlay-scale').value=current().overlay?.scale??1;
  sizeImage();redraw();
}

function sizeImage(){
  if(!active) return;
  const area=$('#photo-area'), scale=zoom*Math.min(area.clientWidth/active.width,area.clientHeight/active.height);
  const w=active.width*scale,h=active.height*scale;
  const maxX=Math.max(0,(w-area.clientWidth)/2),maxY=Math.max(0,(h-area.clientHeight)/2);
  offsetX=Math.min(maxX,Math.max(-maxX,offsetX));offsetY=Math.min(maxY,Math.max(-maxY,offsetY));
  const plane=$('#image-plane');plane.style.width=w+'px';plane.style.height=h+'px';
  plane.style.left='calc(50% + '+offsetX+'px)';plane.style.top='calc(50% + '+offsetY+'px)';
  $('#zoom-home').textContent=fmt(zoom)+'×';$('#zoom-out').disabled=zoom===1;$('#zoom-in').disabled=zoom===8;
}

function zoomPhoto(amount,x=0,y=0){
  const next=Math.max(1,Math.min(8,amount)),ratio=next/zoom;
  offsetX=x+(offsetX-x)*ratio;offsetY=y+(offsetY-y)*ratio;
  zoom=next;sizeImage();
}

function dot(uv,text,kind=''){
  const m=document.createElement('span');m.className='case-dot '+kind;m.dataset.label=text;
  m.style.left=((uv[0]+.5)/active.width*100)+'%';m.style.top=((uv[1]+.5)/active.height*100)+'%';return m;
}

function renderOverlay(){
  const v=current(), manual=v.mode==='manual'&&v.overlay, solved=v.mode==='fit'&&v.solution?.ok;
  $('#cad-overlay').style.opacity=v.opacity/100;
  cad.overlay(active.width,active.height,manual||null,solved?v.solution:null);
  $('#alpha-control').hidden=$('#hide-overlay').hidden=!manual&&!solved;
  $('#scale-control').hidden=!manual;$('#show-fit').hidden=!v.solution?.ok||!!solved;
  $('#overlay-state').textContent=manual?'手工叠加 · 拖动照片中的模型调整位置。':solved?
    '已求解投影 · 水平视场角 '+fmt(v.solution.horizontalFovDeg)+'° · 检查点 RMS '+fmt(v.solution.metrics.checkRmsPx??v.solution.checkRmsPx)+' px':'';
}

function redraw(){
  if(!active)return;
  const v=current(),points=v.points;
  $('#pair-mode').setAttribute('aria-pressed',String(picking));
  $('#pair-mode').textContent=picking?'结束标记':'标记对应点';
  $('#use-spot').disabled=!pending;
  $('#cad-coordinate').hidden=!picking;
  $('#pick-hint').textContent=!picking?'':pending?'已选 '+pending.part+'，请点击原照中的同一位置。':'点击模型表面的一处固定细节，或输入该位置的 STEP 坐标。';
  $('#points-summary').textContent='对应点 '+points.length+' 处 · 镜头参数';
  $('#register').disabled=solving||points.length<8;
  $('#photo-marks').replaceChildren(dot(active.spot,'亮斑','light'),...points.map((p,i)=>dot(p.uv,String(i+1))));
  $('#pairs').replaceChildren(...points.map((p,i)=>{
    const row=document.createElement('li');
    const err=(v.solution??v.diagnostics)?.points?.find(x=>x.id===p.id);
    row.textContent=p.part+' · STEP ('+toStepMm(p.xyz).map(fmt).join(', ')+') mm → '+p.uv.map(fmt).join(', ')+' px'+
      (Number.isFinite(err?.errorPx)?' · '+(err.role==='check'?'检查':'拟合')+' '+fmt(err.errorPx)+' px':'');
    const remove=document.createElement('button');remove.textContent='移除';remove.setAttribute('aria-label','移除对应点 '+(i+1));
    remove.onclick=()=>{points.splice(i,1);clearFit();keep();redraw();};row.append(remove);return row;
  }));
  const spot=locateSpot(manifest.photos,views);
  $('#spot-position').textContent=spot?.ok?'亮斑 STEP 坐标 ('+toStepMm(spot.xyz).map(fmt).join(', ')+') mm · 视线夹角 '+fmt(spot.angleDeg)+'° · 重投影误差 '+spot.errorsPx.map(fmt).join(' / ')+' px'+
    (spot.usedAsControl?.length?' · 亮斑也参与了相机配准':''):spot?.reason||'亮斑在装配中的三维坐标待配准。';
  cad.markers(points,pending,spot);renderOverlay();
}

function clearFit(){
  current().solution=null;current().diagnostics=null;
  if(current().mode==='fit')current().mode='none';
}
function finishPoint(uv){
  if(!pending)return;
  current().points.push({...pending,id:crypto.randomUUID(),uv});
  pending=null;clearFit();keep();redraw();showPanel('inspector');message('已保存这组模型坐标与原照像素。');
}
function modelPick(xyz,part){
  if(!active||!picking)return;
  pending={xyz,part};redraw();showPanel('viewer');
}

async function runRegistration(payload){
  if(local){
    const r=await fetch('./register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    if(!r.ok) throw new Error('本机配准服务返回 HTTP '+r.status);
    return r.json();
  }
  worker??=new Worker('./register-worker.js');
  return new Promise((resolve,reject)=>{
    worker.onmessage=e=>e.data.error?reject(new Error(e.data.error)):resolve(e.data.result);
    worker.onerror=e=>{worker.terminate();worker=null;reject(new Error(e.message));};
    worker.postMessage(payload);
  });
}

async function solve(){
  if(solving)return;
  const owner=current(),photo=active,caseKey=key,signature=JSON.stringify([owner.points,owner.fov]);
  solving=true;redraw();message('正在拟合相机并核对留出的检查点…');
  try{
    const res=await runRegistration({width:photo.width,height:photo.height,points:owner.points,horizontalFovDeg:owner.fov});
    if(key!==caseKey||JSON.stringify([owner.points,owner.fov])!==signature)return;
    if(!res.ok){owner.diagnostics=res;keep();if(active===photo) message(res.reason,true);return;}
    owner.diagnostics=null;
    owner.solution=res;owner.mode='fit';keep();
    if(active===photo) message('已用独立检查点验证相机投影。');
  }catch(e){message(e.message,true);}
  finally{solving=false;redraw();}
}

function download(){
  const spot=locateSpot(manifest.photos,views);
  const data={name:manifest.name,model:manifest.model,modelCoordinateUnit:'meter',cadMetadata:metadata,reference:manifest.reference,
    coordinateNote:'Each registration point xyz is in glTF world meters. STEP coordinates are in millimeters. Original pixels are measured from the top-left pixel center.',
    brightSpot:spot?.ok?{...spot,stepMm:toStepMm(spot.xyz)}:spot,
    photos:manifest.photos.map(p=>({...p,registration:views[p.id]}))};
  const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
  const a=document.createElement('a');a.href=url;a.download='iontrap-registration.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),20000);
}

async function start(){
  setupLayout({storagePrefix:'iontrap',panelLabel:'装配模型',widthShare:45});
  cad=new CadView($('#cad-stage'),$('#cad-overlay'),modelPick);
  new ResizeObserver(sizeImage).observe($('#photo-area'));
  $('#case-file').onchange=async e=>{
    const f=e.target.files[0];if(!f)return;
    e.target.disabled=true;
    try{await openCase(packageReader(await f.arrayBuffer()));if(!local)await localPackage(f);}
    catch(err){message(err.message,true);}finally{e.target.value='';e.target.disabled=false;}
  };
  $('#fit-model').onclick=()=>cad.fit();
  $('#part').onchange=()=>{
    $('#glass').disabled=Boolean($('#part').value);
    cad.showParts($('#part').value,$('#glass').checked);cad.fit();renderOverlay();
  };
  $('#glass').onchange=()=>{cad.showParts($('#part').value,$('#glass').checked);cad.draw();renderOverlay();};
  $('#cad-coordinate').onsubmit=e=>{
    e.preventDefault();
    const fields=Array.from(e.currentTarget.querySelectorAll('input'));
    modelPick(fromStepMm(fields.map(f=>f.valueAsNumber)),'STEP 坐标');
  };
  for(const b of document.querySelectorAll('[data-orientation]'))b.onclick=()=>cad.fit(b.dataset.orientation);
  $('#export-case').onclick=download;$('#register').onclick=solve;
  $('#pair-mode').onclick=()=>{picking=!picking;pending=null;redraw();if(picking)showPanel('inspector');};
  $('#use-spot').onclick=()=>finishPoint([...active.spot]);
  $('#fov').onchange=e=>{
    const field=e.target;
    if(!field.checkValidity()){field.reportValidity();field.value=current().fov??'';return;}
    current().fov=field.value===''?null:field.valueAsNumber;clearFit();keep();redraw();
  };
  $('#overlay-orbit').onclick=()=>{
    const v=current(),previous=v.overlay;
    v.overlay={...cad.manualView(),x:previous?.x??.5,y:previous?.y??.5,scale:previous?.scale??1};v.mode='manual';
    picking=false;pending=null;$('#overlay-scale').value=v.overlay.scale;keep();redraw();
  };
  $('#hide-overlay').onclick=()=>{current().mode='none';keep();renderOverlay();};
  $('#show-fit').onclick=()=>{current().mode='fit';keep();renderOverlay();};
  $('#alpha').oninput=e=>{current().opacity=e.target.valueAsNumber;keep();$('#cad-overlay').style.opacity=current().opacity/100;};
  $('#overlay-scale').oninput=e=>{current().overlay.scale=e.target.valueAsNumber;keep();renderOverlay();};
  $('#zoom-in').onclick=()=>zoomPhoto(zoom*2);$('#zoom-out').onclick=()=>zoomPhoto(zoom/2);$('#zoom-home').onclick=()=>zoomPhoto(1);
  $('#photo-area').addEventListener('wheel',e=>{
    if(!active)return;
    e.preventDefault();
    const r=e.currentTarget.getBoundingClientRect();
    zoomPhoto(zoom*(e.deltaY<0?1.25:.8),e.clientX-r.left-r.width/2,e.clientY-r.top-r.height/2);
  },{passive:false});
  const plane=$('#image-plane');let drag;
  plane.onpointerdown=e=>{
    if((e.button!==0&&e.button!==1)||!active)return;
    const v=current(),r=plane.getBoundingClientRect();
    const moveModel=!picking&&v.mode==='manual'&&e.button===0&&!e.shiftKey;
    drag={id:e.pointerId,sx:e.clientX,sy:e.clientY,x:moveModel?v.overlay.x:offsetX,y:moveModel?v.overlay.y:offsetY,
      r,moveModel,moved:false,canPick:e.button===0&&!e.shiftKey&&picking&&Boolean(pending)};
    plane.setPointerCapture(e.pointerId);
  };
  plane.onpointermove=e=>{
    if(!drag||drag.id!==e.pointerId)return;
    const dx=e.clientX-drag.sx,dy=e.clientY-drag.sy;
    if(Math.hypot(dx,dy)>3)drag.moved=true;
    if(!drag.moved)return;
    if(drag.moveModel){
      current().overlay.x=drag.x+dx/drag.r.width;current().overlay.y=drag.y+dy/drag.r.height;renderOverlay();
    }else{offsetX=drag.x+dx;offsetY=drag.y+dy;sizeImage();}
  };
  plane.onpointerup=e=>{
    if(!drag||drag.id!==e.pointerId||drag.moved||!drag.canPick)return;
    const r=plane.getBoundingClientRect();
    const uv=[(e.clientX-r.left)/r.width*active.width-.5,(e.clientY-r.top)/r.height*active.height-.5];
    finishPoint(uv.map((n,i)=>Math.min((i?active.height:active.width)-1,Math.max(0,n))));
  };
  plane.onlostpointercapture=()=>{if(drag?.moveModel)keep();drag=null;};
  if(local)await openCase(async path=>{
    const r=await fetch('../data/'+path);if(!r.ok)throw new Error('本机案例尚未载入，可使用“打开本机案例包”。');
    return new Uint8Array(await r.arrayBuffer());
  });
  else {
    const saved=await localPackage();
    if(saved&&loadIndex===0)await openCase(packageReader(await saved.arrayBuffer()));
  }
}
start().catch(e=>message(e.message,true));
