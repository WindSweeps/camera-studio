import * as THREE from 'three';
import {OrbitControls} from '../vendor/examples/jsm/controls/OrbitControls.js';
import {GLTFLoader} from '../vendor/examples/jsm/loaders/GLTFLoader.js';

const vector = values => new THREE.Vector3().fromArray(values);
export const toStepMm = ([x,y,z]) => [x*1000,-z*1000,y*1000];
export const fromStepMm = ([x,y,z]) => [x/1000,z/1000,-y/1000];

export class CadView {
  constructor(stage, overlay, onPick) {
    this.stage = stage;
    this.scene = new THREE.Scene();
    this.renderer = new THREE.WebGLRenderer({antialias:true});
    this.renderer.setClearColor(0x142226);
    this.overlayRenderer = new THREE.WebGLRenderer({alpha:true,antialias:true});
    this.overlayRenderer.setClearColor(0x000000,0);
    for (const renderer of [this.renderer,this.overlayRenderer]) renderer.setPixelRatio(Math.min(2,devicePixelRatio));
    stage.append(this.renderer.domElement);
    overlay.append(this.overlayRenderer.domElement);
    this.eye = new THREE.PerspectiveCamera(42,1,.00001,100);
    this.eye.position.set(.5,.42,.7);
    this.orbit = new OrbitControls(this.eye,this.renderer.domElement);
    this.orbit.addEventListener('change',()=>this.draw());
    this.scene.add(new THREE.HemisphereLight(0xffffff,0x809397,2.4));
    for (const [position,intensity] of [[[2,4,3],2.4],[[-3,1,-2],1.2]]) {
      const light = new THREE.DirectionalLight(0xfff4df,intensity);
      light.position.fromArray(position); this.scene.add(light);
    }
    this.marks = new THREE.Group(); this.scene.add(this.marks);
    this.markerMaterial = new THREE.MeshBasicMaterial({color:0x9dffb7,depthTest:false});
    this.markerGeometry = new THREE.SphereGeometry(1,12,8);
    this.resize = new ResizeObserver(()=>this.draw()); this.resize.observe(stage);
    const canvas = this.renderer.domElement;
    let down;
    canvas.addEventListener('pointerdown',e=>{down=e.button===0?[e.clientX,e.clientY]:null;});
    canvas.addEventListener('pointerup',e=>{
      if (!down || Math.hypot(e.clientX-down[0],e.clientY-down[1])>4 || !this.model) return;
      const rect=canvas.getBoundingClientRect();
      const xy=new THREE.Vector2(2*(e.clientX-rect.left)/rect.width-1,1-2*(e.clientY-rect.top)/rect.height);
      const ray=new THREE.Raycaster(); ray.setFromCamera(xy,this.eye);
      const hit=ray.intersectObjects(this.pickable,false)[0];
      if (hit) onPick(hit.point.toArray(),hit.object.userData.partLabel);
    });
  }

  async load(bytes,metadata) {
    const tree = await new GLTFLoader().parseAsync(bytes,'');
    const bounds = new THREE.Box3().setFromObject(tree.scene);
    if (bounds.isEmpty()) throw new Error('模型没有可显示的几何体。');
    if (this.model) {
      this.scene.remove(this.model);
      this.model.traverse(obj=>{
        obj.geometry?.dispose();
        for (const mat of [].concat(obj.material || [])) mat.dispose();
      });
    }
    this.model=tree.scene; this.scene.add(this.model);
    const items=metadata.assembly.roots.flatMap(root=>root.children);
    this.parts=await Promise.all(items.map(async item=>{
      const node=await tree.parser.getDependency('node',item.glbNodeIndex);
      const label=item.name+' · '+item.instanceName;
      const glass=item.name.includes('玻璃');
      node.traverse(obj=>{
        if(!obj.isMesh)return;
        obj.userData.partLabel=label;
        if(glass){
          const translucent=material=>{
            const copy=material.clone();
            copy.transparent=true;copy.opacity=.18;copy.depthWrite=false;
            copy.color.set(0x94c5ce);return copy;
          };
          obj.material=Array.isArray(obj.material)?obj.material.map(translucent):translucent(obj.material);
        }
      });
      return {node,label,glass,id:String(item.glbNodeIndex)};
    }));
    this.showParts('',true);
    this.center=bounds.getCenter(new THREE.Vector3());
    this.radius=Math.max(bounds.getBoundingSphere(new THREE.Sphere()).radius,.0001);
    this.marks.clear(); this.fit('iso');
    let meshes=0; this.model.traverse(o=>{if(o.isMesh) meshes++;});
    return {meshes,parts:this.parts.map(({id,label})=>({id,label})),size:bounds.getSize(new THREE.Vector3()).toArray()};
  }

  showParts(selected,showGlass) {
    this.pickable=[];
    this.visibleBounds=new THREE.Box3();
    for(const part of this.parts){
      part.node.visible=selected?part.id===selected:showGlass||!part.glass;
      if(!part.node.visible)continue;
      this.visibleBounds.expandByObject(part.node);
      part.node.traverse(obj=>{if(obj.isMesh)this.pickable.push(obj);});
    }
  }

  fit(mode='iso') {
    if (!this.model) return;
    const directions={iso:[1,.7,1.15],front:[0,0,1],side:[1,0,0],top:[0,1,.00001]};
    const focus=this.visibleBounds.getBoundingSphere(new THREE.Sphere());
    this.orbit.target.copy(focus.center);
    const aspect=Math.max(.02,this.stage.clientWidth/Math.max(1,this.stage.clientHeight));
    const angle=Math.atan(Math.tan(THREE.MathUtils.degToRad(21))*Math.min(1,aspect));
    this.eye.position.copy(focus.center).addScaledVector(vector(directions[mode]).normalize(),focus.radius*1.1/Math.sin(angle));
    this.orbit.minDistance=this.radius*.015; this.orbit.maxDistance=this.radius*80;
    this.orbit.update(); this.draw();
  }

  draw() {
    const w=this.stage.clientWidth,h=this.stage.clientHeight;
    if (!this.model || !w || !h) return;
    this.renderer.setSize(w,h,false);
    const d=this.eye.position.distanceTo(this.center);
    this.eye.near=Math.max(this.radius*.0001,d-this.radius*1.4);
    this.eye.far=d+this.radius*3;
    this.eye.aspect=w/h; this.eye.updateProjectionMatrix();
    this.renderer.render(this.scene,this.eye);
  }

  markers(points,pending,spot) {
    this.marks.clear();
    for (const p of [...points,...(pending?[pending]:[])]) {
      const marker=new THREE.Mesh(this.markerGeometry,this.markerMaterial);
      marker.scale.setScalar(this.radius*.013); marker.position.fromArray(p.xyz);
      marker.renderOrder=5; this.marks.add(marker);
    }
    if(spot?.ok){
      this.spotMaterial??=new THREE.MeshBasicMaterial({color:0xffcb65,depthTest:false});
      const marker=new THREE.Mesh(this.markerGeometry,this.spotMaterial);
      marker.scale.setScalar(this.radius*.018);marker.position.fromArray(spot.xyz);
      marker.renderOrder=6;this.marks.add(marker);
    }
    this.draw();
  }

  manualView() {
    const distance=this.eye.position.distanceTo(this.orbit.target);
    return {quaternion:this.eye.quaternion.toArray(),center:this.orbit.target.toArray(),
      halfHeight:distance*Math.tan(THREE.MathUtils.degToRad(this.eye.fov/2)),x:.5,y:.5,scale:1};
  }

  overlay(width,height,settings,solution) {
    const r=this.overlayRenderer;
    r.setSize(width,height,false);
    if (!this.model || (!settings && !solution)) {r.clear(); return;}
    let eye;
    if (solution) {
      eye=new THREE.PerspectiveCamera();
      new THREE.Matrix4().set(...solution.cameraToWorld.flat()).decompose(eye.position,eye.quaternion,eye.scale);
      const near=this.radius*.0001, far=eye.position.distanceTo(this.center)+this.radius*4;
      const [[fx,,cx],[,fy,cy]]=solution.K;
      eye.projectionMatrix.makePerspective((-.5-cx)*near/fx,(width-.5-cx)*near/fx,
        (cy+.5)*near/fy,(cy+.5-height)*near/fy,near,far);
    } else {
      const half=(settings.halfHeight??this.radius*1.24)/settings.scale*Math.max(1,height/width);
      eye=new THREE.OrthographicCamera(-half*width/height,half*width/height,half,-half,this.radius*.001,this.radius*8);
      eye.quaternion.fromArray(settings.quaternion);
      eye.position.copy(settings.center?vector(settings.center):this.center).addScaledVector(new THREE.Vector3(0,0,1).applyQuaternion(eye.quaternion),this.radius*3);
      eye.updateProjectionMatrix();
      eye.projectionMatrix.elements[12]+=2*(settings.x-.5);
      eye.projectionMatrix.elements[13]-=2*(settings.y-.5);
    }
    eye.projectionMatrixInverse.copy(eye.projectionMatrix).invert();
    this.marks.visible=false;
    try {r.render(this.scene,eye);} finally {this.marks.visible=true;}
  }
}
