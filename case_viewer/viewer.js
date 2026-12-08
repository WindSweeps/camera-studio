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
let group,option,holeDraft;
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

function mergeReferencePairs(photo,view){
  if(!photo.referencePairs?.length)return false;
  const seen=new Set(view.seenReferenceIds??[]);
  const prior=seen.size;
  let added=false;
  for(const entry of photo.referencePairs){
    if(seen.has(entry.id))continue;
    if(!entry.id||entry.xyz?.length!==3||entry.uv?.length!==2||![...entry.xyz,...entry.uv].every(Number.isFinite)){
      throw new Error('案例中的已确认参考点缺少编号或有效坐标。');
    }
    seen.add(entry.id);
    const exists=view.points.some(p=>p.id===entry.id||
      (entry.landmark&&p.landmark?.groupId===entry.landmark.groupId&&p.landmark.option===entry.landmark.option&&p.landmark.pointId===entry.landmark.pointId)||
      Math.hypot(...p.xyz.map((v,i)=>v-entry.xyz[i]))<1e-7||Math.hypot(...p.uv.map((v,i)=>v-entry.uv[i]))<1);
    if(!exists){view.points.push(structuredClone(entry));added=true;}
  }
  if(added)invalidateFit(view);
  if(seen.size===prior)return false;
  view.seenReferenceIds=[...seen];return true;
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
  let merged=false;
  for(const p of spec.photos){
    views[p.id]??=fresh();
    if(mergeReferencePairs(p,views[p.id]))merged=true;
  }
  if(merged)keep();
  $('#cad-empty').hidden=true;
  $('#model-info').textContent='STEP 装配 '+cadMeta.cadBoundsMm.size.map(fmt).join(' × ')+' mm · '+model.parts.length+' 个零件实例';
  $('#part').replaceChildren(new Option('完整装配',''),...model.parts.map(p=>new Option(p.label,p.id)));
  $('#glass').checked=true;$('#glass').disabled=false;$('#part-tools').hidden=false;
  $('#export-case').disabled=false;$('#case-inspector').hidden=false;
  $('#photo-tabs').replaceChildren(...spec.photos.map(photo=>{
    const b=document.createElement('button'); b.textContent=photo.name; b.dataset.id=photo.id;
    b.onclick=()=>selectPhoto(photo);return b;
  }));
  const groups=spec.landmarkGroups??[];
  $('#landmarks').hidden=!groups.length;
  $('#landmark-group').replaceChildren(new Option('选择孔组',''),...groups.map(g=>new Option(g.label,String(g.id))));
  const previousPhoto=groups.length?localStorage.getItem('iontrap.activePhoto:'+key):null;
  selectPhoto(spec.photos.find(p=>p.id===previousPhoto)??spec.photos[0]);
  if(group?.cadOptions?.length===1&&option)cad.frameHoles();
  message('模型和两张原照已载入。可旋转装配，或选择同一处实物细节进行配准。');
}

function selectPhoto(p) {
  active=p;pending=null;picking=false;zoom=1;offsetX=offsetY=0;
  if(manifest.landmarkGroups?.length)localStorage.setItem('iontrap.activePhoto:'+key,p.id);
  const groups=(manifest.landmarkGroups??[]).filter(g=>g.photoId===p.id);
  setGroup(groups.find(g=>g.id===current().landmarkGroup)??groups[0]);
  $('#photo').src=photoUrls[manifest.photos.indexOf(p)];$('#photo').alt=p.name+'原照';
  $('#image-plane').hidden=false;$('#photo-zoom').hidden=false;
  for(const b of $('#photo-tabs').children) b.setAttribute('aria-pressed',String(b.dataset.id===p.id));
  $('#physical').textContent=[p.width+' × '+p.height+' px',p.note,p.planeReading?.description,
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

function dot(uv,text,kind='',tag='span'){
  const m=document.createElement(tag);m.className='case-dot '+kind;m.dataset.label=text;
  m.style.left=((uv[0]+.5)/active.width*100)+'%';m.style.top=((uv[1]+.5)/active.height*100)+'%';return m;
}

function setGroup(next){
  group=next;holeDraft=null;
  const options=group?.cadOptions??[];
  const saved=group&&current().landmarkOptions?.[group.id];
  const used=current().points.find(p=>group&&p.landmark?.groupId===group.id)?.landmark.option;
  option=options.find(o=>o.label===(saved??used))??(options.length===1?options[0]:null);
  $('#landmark-group').value=group?.id??'';
  $('#landmark-option').replaceChildren(new Option('选择 CAD 方案',''),...options.map(o=>new Option(o.label,o.label)));
  $('#landmark-option').value=option?.label??'';
}

function activateGroup(id){
  const next=manifest.landmarkGroups?.find(g=>String(g.id)===id);
  if(next&&next.photoId!==active.id)selectPhoto(manifest.photos.find(p=>p.id===next.photoId));
  setGroup(next);pending=null;picking=false;
  current().landmarkGroup=group?.id??null;keep();redraw();
  if(option&&$('#cad-stage').clientWidth)frameCadGroup(false);
}

function frameCadGroup(switchPanel=true){
  if(!option)return;
  if(picking){picking=false;pending=null;redraw();}
  if(switchPanel)showPanel('inspector');
  if($('#part').value){
    $('#part').value='';$('#glass').disabled=false;
    cad.showParts('',$('#glass').checked);renderOverlay();
  }
  cad.frameHoles();
}

function framePhotoRegion(){
  showPanel('viewer');
  if(!group)return;
  const coordinates=[...(group.imageCenters??[]),...(group.imageSegment??[])];
  let region=group.region;
  if(!region&&coordinates.length){
    const us=coordinates.map(p=>p[0]),vs=coordinates.map(p=>p[1]);
    region=[Math.min(...us),Math.min(...vs),Math.max(...us)-Math.min(...us),Math.max(...vs)-Math.min(...vs)];
  }
  if(!region)return;
  const [x,y,w,h]=region,area=$('#photo-area');
  const base=Math.min(area.clientWidth/active.width,area.clientHeight/active.height);
  if(!base)return;
  zoom=Math.max(1,Math.min(8,.75*Math.min(area.clientWidth/Math.max(w,1),area.clientHeight/Math.max(h,1))/base));
  offsetX=(active.width/2-x-w/2)*base*zoom;offsetY=(active.height/2-y-h/2)*base*zoom;sizeImage();
}

function chooseHole(id){
  const point=option?.points.find(p=>p.id===id);
  if(!point)return;
  holeDraft={point,uv:null,centerIndex:null};pending=null;picking=false;
  redraw();framePhotoRegion();
}

function choosePixel(uv,index=null){
  if(!holeDraft)return;
  holeDraft.uv=[...uv];holeDraft.centerIndex=index;redraw();
}

function conflict(){
  if(!holeDraft)return '';
  const pts=current().points,xyz=fromStepMm(holeDraft.point.stepMm);
  const other=pts.find(p=>p.landmark?.groupId===group.id&&p.landmark.option!==option.label);
  if(other)return `本组已有“${other.landmark.option}”的对应点。撤销该方案的点后可以更换。`;
  if(pts.some(p=>(p.landmark?.groupId===group.id&&p.landmark.option===option.label&&p.landmark.pointId===holeDraft.point.id)||
    Math.hypot(...p.xyz.map((n,i)=>n-xyz[i]))<1e-7))return '这个 CAD 孔已有对应点。';
  if(holeDraft.uv&&pts.some(p=>Math.hypot(...p.uv.map((n,i)=>n-holeDraft.uv[i]))<1))return '这个照片位置已有对应点。';
  return '';
}

function confirmHole(){
  if(!holeDraft?.uv||conflict())return;
  const {point,uv,centerIndex}=holeDraft,index=option.points.indexOf(point)+1;
  current().points.push({id:crypto.randomUUID(),xyz:fromStepMm(point.stepMm),uv,part:`${group.label} · ${option.label} · CAD 孔 ${index}`,
    landmark:{groupId:group.id,option:option.label,pointId:point.id,stepMm:[...point.stepMm],imageCenterIndex:centerIndex}});
  holeDraft=null;clearFit();keep();redraw();message(`已保存 ${group.label} 的 CAD 孔 ${index} 与照片像素。`);
}

function numberedButtons(host,items,makeLabel,selected,onClick){
  host.replaceChildren(...items.map((item,index)=>{
    const b=document.createElement('button');b.className='hole-choice';b.textContent=makeLabel(index);
    b.setAttribute('aria-pressed',String(selected(item,index)));b.onclick=()=>onClick(item,index);return b;
  }));
}

function photoLandmarks(){
  const layer=$('#photo-landmarks');layer.replaceChildren();
  const ns='http://www.w3.org/2000/svg';
  for(const g of (manifest.landmarkGroups??[]).filter(g=>g.photoId===active.id)){
    if(g.region){
      const [x,y,w,h]=g.region,box=document.createElement('div');
      box.className='hole-region'+(group===g?' is-active':'');
      Object.assign(box.style,{left:100*x/active.width+'%',top:100*y/active.height+'%',width:100*w/active.width+'%',height:100*h/active.height+'%'});
      const b=document.createElement('button');b.className='hole-region-name';b.textContent=g.label;b.setAttribute('aria-label','查看'+g.label);
      if(y<30)b.style.bottom='auto';
      b.onpointerdown=e=>e.stopPropagation();b.onpointerup=e=>e.stopPropagation();
      b.onclick=()=>{activateGroup(String(g.id));framePhotoRegion();};box.append(b);layer.append(box);
    }
    if(g.inspection?.region){
      const [x,y,w,h]=g.inspection.region,box=document.createElement('div');
      box.className='hole-inspection';box.setAttribute('aria-label',g.inspection.label);
      Object.assign(box.style,{left:100*x/active.width+'%',top:100*y/active.height+'%',width:100*w/active.width+'%',height:100*h/active.height+'%'});
      const name=document.createElement('span');name.textContent=g.inspection.label;box.append(name);layer.append(box);
    }
    (g.imageCenters??[]).forEach((uv,i)=>{
      const text='图 '+String.fromCharCode(65+i);
      const interactive=!picking&&(!holeDraft||group===g);
      const marker=dot(uv,text,'hole-center'+(group===g?' is-active':''),interactive?'button':'span');
      if(interactive){
        marker.setAttribute('aria-label',`${g.label}，${text}，原图孔心`);
        marker.onpointerdown=e=>e.stopPropagation();marker.onpointerup=e=>e.stopPropagation();
        marker.onclick=()=>{if(holeDraft)choosePixel(uv,i);else{activateGroup(String(g.id));framePhotoRegion();}};
      }
      layer.append(marker);
    });
    if(g.imageSegment?.length===2){
      const [a,b]=g.imageSegment,svg=document.createElementNS(ns,'svg'),line=document.createElementNS(ns,'line');
      svg.classList.add('hole-segment');svg.setAttribute('viewBox',`0 0 ${active.width} ${active.height}`);
      svg.setAttribute('aria-label','刀片边缘');
      for(const [key,value] of Object.entries({x1:a[0]+.5,y1:a[1]+.5,x2:b[0]+.5,y2:b[1]+.5}))line.setAttribute(key,value);
      svg.append(line);layer.append(svg);
      const name=document.createElement('span');name.className='hole-segment-name';name.textContent='刀片边缘';
      name.style.left=50*(a[0]+b[0]+1)/active.width+'%';name.style.top=50*(a[1]+b[1]+1)/active.height+'%';layer.append(name);
    }
  }
  if(holeDraft?.uv)layer.append(dot(holeDraft.uv,'待确认','hole-draft'));
}

function showLandmarks(){
  photoLandmarks();cad.referenceHoles(picking?null:option,holeDraft?.point.id,picking?null:group?.cadSegmentStepMm);
  $('#landmark-note').textContent=group?.note??'';
  $('#landmark-options').hidden=!group?.cadOptions?.length;
  $('#landmark-photo').disabled=!group;$('#landmark-cad').disabled=!option;
  numberedButtons($('#cad-hole-buttons'),option?.points??[],i=>'CAD 孔 '+(i+1),p=>p.id===holeDraft?.point.id,p=>chooseHole(p.id));
  $('#landmark-pair').hidden=!holeDraft;
  $('#landmark-undo').hidden=!group||!current().points.some(p=>p.landmark?.groupId===group.id);
  if(!holeDraft)return;
  const i=option.points.indexOf(holeDraft.point)+1,reason=conflict();
  const choices=group.imageCenters??[];
  $('#landmark-hint').textContent=reason||(`CAD 孔 ${i} · `+(holeDraft.uv?`照片 (${holeDraft.uv.map(fmt).join(', ')}) px`:choices.length?'请选择相应的照片孔心，或点击原照。':'请在原照中点击相应的孔心。'));
  numberedButtons($('#image-hole-buttons'),choices,j=>'图 '+String.fromCharCode(65+j),(_,j)=>j===holeDraft.centerIndex,(uv,j)=>choosePixel(uv,j));
  $('#landmark-confirm').disabled=!holeDraft.uv||Boolean(reason);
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
  showLandmarks();cad.markers(points,pending,spot);renderOverlay();
}

function invalidateFit(view){
  view.solution=null;view.diagnostics=null;
  if(view.mode==='fit')view.mode='none';
}
function clearFit(){invalidateFit(current());}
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
  const data={name:manifest.name,model:manifest.model,modelCoordinateUnit:'meter',cadMetadata:metadata,reference:manifest.reference,manifest,
    coordinateNote:'Each registration point xyz is in glTF world meters. STEP coordinates are in millimeters. Original pixels are measured from the top-left pixel center.',
    brightSpot:spot?.ok?{...spot,stepMm:toStepMm(spot.xyz)}:spot,
    photos:manifest.photos.map(p=>({...p,registration:views[p.id]}))};
  const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
  const a=document.createElement('a');a.href=url;a.download='iontrap-registration.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),20000);
}

async function start(){
  setupLayout({storagePrefix:'iontrap',panelLabel:'装配模型',widthShare:45});
  cad=new CadView($('#cad-stage'),$('#cad-overlay'),modelPick,chooseHole);
  new ResizeObserver(sizeImage).observe($('#photo-area'));
  $('#case-file').onchange=async e=>{
    const f=e.target.files[0];if(!f)return;
    e.target.disabled=true;
    try{await openCase(packageReader(await f.arrayBuffer()));if(!local)await localPackage(f);}
    catch(err){message(err.message,true);}finally{e.target.value='';e.target.disabled=false;}
  };
  $('#fit-model').onclick=()=>cad.fit();
  $('#landmark-group').onchange=e=>activateGroup(e.target.value);
  $('#landmark-option').onchange=e=>{
    option=group.cadOptions.find(o=>o.label===e.target.value);holeDraft=null;
    (current().landmarkOptions??={})[group.id]=option?.label??'';keep();redraw();
    if(option)frameCadGroup();
  };
  $('#landmark-cad').onclick=()=>frameCadGroup();
  $('#landmark-photo').onclick=framePhotoRegion;
  $('#landmark-confirm').onclick=confirmHole;
  $('#landmark-cancel').onclick=()=>{holeDraft=null;redraw();};
  $('#landmark-undo').onclick=()=>{
    const pts=current().points,index=pts.findLastIndex(p=>p.landmark?.groupId===group.id);
    if(index<0)return;
    pts.splice(index,1);clearFit();keep();redraw();message('已撤销本组最近一次对应。');
  };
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
  $('#pair-mode').onclick=()=>{picking=!picking;pending=null;holeDraft=null;redraw();if(picking)showPanel('inspector');};
  $('#use-spot').onclick=()=>finishPoint([...active.spot]);
  $('#fov').onchange=e=>{
    const field=e.target;
    if(!field.checkValidity()){field.reportValidity();field.value=current().fov??'';return;}
    current().fov=field.value===''?null:field.valueAsNumber;clearFit();keep();redraw();
  };
  $('#overlay-orbit').onclick=()=>{
    const v=current(),previous=v.overlay;
    v.overlay={...cad.manualView(),x:previous?.x??.5,y:previous?.y??.5,scale:previous?.scale??1};v.mode='manual';
    picking=false;pending=null;holeDraft=null;$('#overlay-scale').value=v.overlay.scale;keep();redraw();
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
    const moveModel=!picking&&!holeDraft&&v.mode==='manual'&&e.button===0&&!e.shiftKey;
    drag={id:e.pointerId,sx:e.clientX,sy:e.clientY,x:moveModel?v.overlay.x:offsetX,y:moveModel?v.overlay.y:offsetY,
      r,moveModel,moved:false,canPick:e.button===0&&!e.shiftKey&&Boolean(holeDraft||picking&&pending)};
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
    const clipped=uv.map((n,i)=>Math.min((i?active.height:active.width)-1,Math.max(0,n)));
    if(holeDraft){
      const centers=group.imageCenters??[];
      let nearest=-1,best=8;
      centers.forEach((p,i)=>{
        const distance=Math.hypot((p[0]-uv[0])*r.width/active.width,(p[1]-uv[1])*r.height/active.height);
        if(distance<best){nearest=i;best=distance;}
      });
      if(nearest>=0)choosePixel(centers[nearest],nearest);else choosePixel(clipped);
    }else finishPoint(clipped);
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
