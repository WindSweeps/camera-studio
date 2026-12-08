import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const UP = new THREE.Vector3(0, 1, 0);
const FLOOR = new THREE.Plane(UP, 0);
const PERSPECTIVE = new THREE.Vector3(0.9, 0.68, 1.4).normalize();
const CAMERA_COLOR = '#8fabbc';
const REFERENCE_COLOR = '#ffc854';
const vector = values => new THREE.Vector3().fromArray(values);
const asRadians = THREE.MathUtils.degToRad;

function lineSegments(positions, color, opacity = 1) {
  const geometry = new THREE.BufferGeometry().setFromPoints(positions);
  const material = new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity });
  return new THREE.LineSegments(geometry, material);
}

function release(object) {
  object.removeFromParent();
  object.traverse(child => {
    child.geometry?.dispose();
    child.material?.dispose();
  });
}

function cameraFrame(camera) {
  if (camera.fovUnknown) return null;
  const center = vector(camera.position);
  const forward = vector(camera.target).sub(center);
  const focusDistance = forward.length();
  if (!focusDistance) return null;
  forward.divideScalar(focusDistance);
  const right = new THREE.Vector3().crossVectors(forward, UP);
  if (right.lengthSq() < 1e-16) right.set(1, 0, 0).addScaledVector(forward, -forward.x);
  right.normalize().applyAxisAngle(forward, asRadians(camera.roll || 0));
  const down = new THREE.Vector3().crossVectors(forward, right).normalize();

  const width = camera.width || 4;
  const height = camera.height || 3;
  const dimension = camera.fovAxis === 'vertical' ? height : width;
  const focal = dimension / (2 * Math.tan(asRadians(camera.fov) / 2));
  const { fx, fy, cx, cy } = camera.intrinsic ?? {
    fx: focal, fy: focal, cx: (width - 1) / 2, cy: (height - 1) / 2,
  };
  return {center, forward, right, down, focusDistance, width, height, fx, fy, cx, cy};
}

function cameraGlyph(camera, depth, color, selected) {
  const glyph = new THREE.Group();
  glyph.position.copy(vector(camera.position));
  glyph.userData.cameraId = camera.id;
  if (Array.isArray(camera.referencePoint)) {
    const end = vector(camera.referencePoint).sub(glyph.position);
    const guide = lineSegments([new THREE.Vector3(), end], REFERENCE_COLOR, selected ? 0.95 : 0.72);
    guide.material.depthWrite = false;
    guide.userData.referenceGuide = true;
    glyph.add(guide);
  }
  if (camera.fovUnknown) {
    const center = new THREE.Mesh(new THREE.SphereGeometry(depth * 0.1, 12, 8), new THREE.MeshBasicMaterial({color}));
    center.userData.opticalCenter = true;
    glyph.add(center);
    return glyph;
  }
  const frame = cameraFrame(camera);
  if (!frame) return glyph.children.length ? glyph : null;
  const {forward, right, down, width, height, fx, fy, cx, cy} = frame;
  // 像素中心使用整数坐标，照片边界位于半个像素以外。
  const corner = (x, y) => forward.clone().multiplyScalar(depth)
    .addScaledVector(right, (x - cx) * depth / fx)
    .addScaledVector(down, (y - cy) * depth / fy);
  const corners = [corner(-0.5, -0.5), corner(width - 0.5, -0.5),
    corner(width - 0.5, height - 0.5), corner(-0.5, height - 0.5)];
  const origin = new THREE.Vector3();
  const edges = [];
  for (let i = 0; i < 4; i++) edges.push(origin, corners[i], corners[i], corners[(i + 1) % 4]);
  const top = corners[0].clone().lerp(corners[1], 0.5);
  const marker = top.clone().addScaledVector(down, -depth * 0.12);
  edges.push(corners[0].clone().lerp(top, 0.65), marker, marker, corners[1].clone().lerp(top, 0.65));
  glyph.add(lineSegments(edges, color));
  const faceGeometry = new THREE.BufferGeometry().setFromPoints(corners);
  faceGeometry.setIndex([0, 1, 2, 0, 2, 3]);
  const face = new THREE.Mesh(faceGeometry, new THREE.MeshBasicMaterial({
    color, transparent: true, opacity: selected ? 0.16 : 0.065, side: THREE.DoubleSide, depthWrite: false,
  }));
  glyph.add(face);
  const body = new THREE.Mesh(new THREE.BoxGeometry(depth * 0.24, depth * 0.18, depth * 0.15),
    new THREE.MeshBasicMaterial({ color }));
  body.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, down.clone().negate(), forward.clone().negate()));
  body.position.addScaledVector(forward, -0.075 * depth);
  glyph.add(body);
  return glyph;
}

function makeLabel(container, text, color, onSelect) {
  const element = document.createElement(onSelect ? 'button' : 'span');
  element.textContent = text;
  Object.assign(element.style, {
    position: 'absolute', left: '0', top: '0', padding: onSelect ? '2px 6px' : '0', margin: '0',
    border: '0', borderRadius: '3px', background: onSelect ? 'var(--viewport-bg, #131b22)' : 'transparent',
    color, fontFamily: 'inherit', fontWeight: '500', fontSize: '12px',
    lineHeight: '18px', whiteSpace: 'nowrap', maxWidth: '144px', overflow: 'hidden', textOverflow: 'ellipsis',
    pointerEvents: onSelect ? 'auto' : 'none', cursor: onSelect ? 'pointer' : 'default',
  });
  if (onSelect) {
    element.type = 'button';
    element.title = text;
    element.addEventListener('pointerdown', event => event.stopPropagation());
    element.addEventListener('click', onSelect);
  }
  container.append(element);
  return element;
}

export class SceneViewport {
  constructor(container, { onSelect, onPlace, onSelection, onPhotoViewChange, imageUrl } = {}) {
    this.container = container;
    this.onSelect = onSelect;
    this.onPlace = onPlace;
    this.onSelection = onSelection;
    this.onPhotoViewChange = onPhotoViewChange;
    this.photoId = null;
    this.photoRect = null;
    this.imageUrl = imageUrl;
    this.pickMode = 'orbit';
    this.displayMode = 'surface';
    this.selectedPoints = [];
    this.selectionLabels = [];
    this.pointSize = 0;
    const theme = getComputedStyle(container);
    if (theme.position === 'static') container.style.position = 'relative';
    this.accent = theme.getPropertyValue('--viewport-accent').trim() || '#6ed9bd';
    const background = theme.getPropertyValue('--viewport-bg').trim() || '#131b22';
    const gridColor = theme.getPropertyValue('--viewport-grid').trim() || '#31404b';
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setClearColor(background);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    const canvas = this.renderer.domElement;
    canvas.tabIndex = 0;
    canvas.setAttribute('aria-label', '三维场景，可使用方向键平移视图');
    Object.assign(canvas.style, { position: 'absolute', inset: '0', display: 'block', width: '100%', height: '100%' });
    container.append(canvas);
    this.overlay = document.createElement('div');
    Object.assign(this.overlay.style, { position: 'absolute', inset: '0', overflow: 'hidden', pointerEvents: 'none' });
    container.append(this.overlay);
    this.referenceLabel = makeLabel(this.overlay, '参考原点', REFERENCE_COLOR);
    this.referenceLabel.dataset.referenceOrigin = 'true';
    this.referenceLabel.hidden = true;
    Object.assign(this.referenceLabel.style, {padding:'2px 5px', background:'#18232c', overflow:'visible',
      boxShadow:'0 0 0 1px #796d4f', zIndex:'1', visibility:'visible'});
    const originDot = document.createElement('span');
    Object.assign(originDot.style, {position:'absolute', left:'-12px', top:'50%', width:'10px', height:'10px',
      transform:'translate(-50%, -50%)', background:REFERENCE_COLOR, border:'2px solid #19242e',
      borderRadius:'50%', boxShadow:'0 0 0 1px #ffdda1', boxSizing:'border-box'});
    this.referenceLabel.append(originDot);
    this.scene = new THREE.Scene();
    this.annotations = new THREE.Group();
    this.scene.add(this.annotations);
    this.surfaceTextures = [];
    this.pickScene = new THREE.Scene();
    this.pickMaterial = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, blending: THREE.NoBlending, toneMapped: false,
      uniforms: { diameter: { value: 1 } },
      vertexShader: `
        uniform float diameter;
        flat out uint pointId;
        void main() {
          pointId = uint(gl_VertexID) + 1u;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = diameter;
        }`,
      fragmentShader: `
        flat in uint pointId;
        out vec4 marker;
        void main() {
          marker = vec4(float(pointId & 255u), float((pointId >> 8u) & 255u),
                        float((pointId >> 16u) & 255u), 255.0) / 255.0;
        }`,
    });
    this.pickTarget = new THREE.WebGLRenderTarget(1, 1, {
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, stencilBuffer: false,
    });
    this.viewer = new THREE.PerspectiveCamera(42, 1, 0.01, 10000);
    this.viewer.position.copy(PERSPECTIVE).multiplyScalar(7);
    this.controls = new OrbitControls(this.viewer, container);
    this.controls.listenToKeyEvents(canvas);
    this.controls.addEventListener('change', () => this.requestRender());
    this.controls.update();
    this.grid = new THREE.GridHelper(80, 80, gridColor, gridColor);
    this.scene.add(this.grid);
    this.axes = new THREE.Group();
    this.axisLabels = [];
    for (const [text, end, color] of [['X', [1, 0, 0], '#d48881'], ['Y', [0, 1, 0], '#78bd91'], ['Z', [0, 0, 1], '#82afda']]) {
      const position = vector(end);
      this.axes.add(lineSegments([new THREE.Vector3(), position], color));
      this.axisLabels.push({ position, element: makeLabel(this.overlay, text, color) });
    }
    this.scene.add(this.axes);
    this.cameras = [];
    this.glyphs = [];
    this.labels = [];
    this.cloudBounds = new THREE.Box3();
    this.bounds = new THREE.Box3();
    this.depthBounds = new THREE.Box3();
    this.raycaster = new THREE.Raycaster();
    this.events = new AbortController();
    const options = { signal: this.events.signal };
    const capture = {signal: this.events.signal, capture: true};
    container.addEventListener('pointerdown', event => {
      if (this.photoId) {
        if (!event.isPrimary) this.leavePhotoView(true);
        else this.photoPress = [event.clientX, event.clientY];
      }
    }, capture);
    container.addEventListener('pointermove', event => {
      if (this.photoId && this.photoPress && event.buttons &&
          Math.hypot(event.clientX - this.photoPress[0], event.clientY - this.photoPress[1]) > 4) this.leavePhotoView(true);
    }, capture);
    container.addEventListener('wheel', () => this.leavePhotoView(true), {...capture, passive: true});
    canvas.addEventListener('keydown', event => {
      if (event.key.startsWith('Arrow')) this.leavePhotoView(true);
    }, capture);
    container.addEventListener('pointerdown', event => {
      this.press = event.isPrimary && event.button === 0 ? [event.clientX, event.clientY] : null;
    }, options);
    container.addEventListener('pointercancel', () => { this.press = null; }, options);
    container.addEventListener('pointerup', event => this.clickViewport(event), options);
    canvas.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || this.placing || this.pickMode === 'orbit') return;
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      this.pickAt(rect.left + rect.width / 2, rect.top + rect.height / 2, 4);
    }, options);
    this.resize = new ResizeObserver(() => this.requestRender());
    this.resize.observe(container);
    this.requestRender();
  }

  requestRender() {
    if (this.frame || this.disposed) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.render();
    });
  }

  update(cameras, points, selectedId, surface = null) {
    const firstCamera = !this.cameras.length && cameras.length;
    const changedCloud = points !== this.points;
    const newCloud = changedCloud && points?.length;
    this.cameras = cameras;
    if (this.photoId) {
      const source = cameras.find(camera => camera.id === this.photoId);
      this.photoFrame = source && cameraFrame(source);
      if (!this.photoFrame) this.leavePhotoView(false);
    }
    this.selectedId = selectedId;
    if (changedCloud) this.setCloud(points);
    if (changedCloud || surface !== this.surfaceData) this.setSurface(surface);
    this.bounds.copy(this.cloudBounds);
    this.referenceOrigin = this.cloudReference;
    for (const cam of cameras) {
      this.bounds.expandByPoint(vector(cam.position));
      if (Array.isArray(cam.referencePoint)) {
        const reference = vector(cam.referencePoint);
        this.bounds.expandByPoint(reference);
        if (!this.referenceOrigin) this.referenceOrigin = reference;
      }
    }
    this.referenceLabel.hidden = !this.referenceOrigin;
    // 相机编辑时将观察目标纳入取景，得到点云后使用照片实际覆盖的空间。
    if (this.cloudBounds.isEmpty()) {
      for (const cam of cameras) {
        if (!cam.fovUnknown && cam.target) this.bounds.expandByPoint(vector(cam.target));
      }
    }
    const radius = this.bounds.getBoundingSphere(new THREE.Sphere()).radius;
    this.radius = radius > 0 ? radius : 1;
    for (const glyph of this.glyphs) release(glyph);
    for (const label of this.labels) label.element.remove();
    this.glyphs = [];
    this.labels = [];
    for (const cam of cameras) {
      const selected = cam.id === selectedId;
      const color = selected ? this.accent : CAMERA_COLOR;
      const depth = cam.fovUnknown ? this.radius * 0.22 :
        Math.min(this.radius * 0.22, vector(cam.position).distanceTo(vector(cam.target)) * 0.28);
      const glyph = cameraGlyph(cam, depth, color, selected);
      if (!glyph) continue;
      this.scene.add(glyph);
      this.glyphs.push(glyph);
      const element = makeLabel(this.overlay, cam.name, color, () => this.onSelect?.(cam.id));
      element.dataset.cameraId = cam.id;
      element.setAttribute('aria-pressed', String(selected));
      element.style.pointerEvents = this.pickMode === 'orbit' ? 'auto' : 'none';
      element.tabIndex = this.pickMode === 'orbit' ? 0 : -1;
      this.labels.push({ position: glyph.position, element, selected });
    }
    this.depthBounds.makeEmpty();
    if (this.cloud) this.depthBounds.copy(this.cloud.geometry.boundingBox);
    for (const glyph of this.glyphs) this.depthBounds.expandByObject(glyph);
    if (!this.photoId && (firstCamera || newCloud)) this.fit();
    this.requestRender();
  }

  setCloud(points) {
    if (this.selectedPoints.length) this.clearSelection();
    this.pickCloud?.removeFromParent();
    this.pickCloud = null;
    this.points = points;
    this.cloudReference = null;
    this.cloudBounds.makeEmpty();
    if (this.cloud) release(this.cloud);
    this.cloud = null;
    if (!points?.length) return;
    const positions = new Float32Array(points.length * 3);
    const colors = new Float32Array(points.length * 3);
    const color = new THREE.Color();
    const samples = [[], [], []];
    const step = Math.max(1, Math.floor(points.length / 3000));
    for (let i = 0; i < points.length; i++) {
      const { xyz, rgb } = points[i];
      if (points[i].referenceOrigin && !this.cloudReference) this.cloudReference = vector(xyz);
      positions.set(xyz, i * 3);
      color.setRGB(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, THREE.SRGBColorSpace).toArray(colors, i * 3);
      if (i % step === 0) xyz.forEach((value, axis) => samples[axis].push(value));
    }
    for (let axis = 0; axis < 3; axis++) {
      const values = samples[axis].sort((a, b) => a - b);
      const trim = Math.floor(values.length * 0.01);
      this.cloudBounds.min.setComponent(axis, values[trim]);
      this.cloudBounds.max.setComponent(axis, values[values.length - 1 - trim]);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geometry.computeBoundingBox();
    this.cloud = new THREE.Points(geometry, new THREE.PointsMaterial({
      size: 3, sizeAttenuation: false, vertexColors: true,
    }));
    this.scene.add(this.cloud);
    this.pickCloud = new THREE.Points(geometry, this.pickMaterial);
    this.pickScene.add(this.pickCloud);
  }

  setSurface(surface) {
    this.surfaceData = surface;
    if (this.surfaceGroup) release(this.surfaceGroup);
    for (const texture of this.surfaceTextures) texture.dispose();
    this.surfaceTextures = [];
    if (this.looseCloud) {
      this.looseCloud.removeFromParent();
      this.looseCloud.geometry.dispose();
    }
    this.surfaceGroup = null;
    this.looseCloud = null;
    if (!this.cloud || !surface?.triangleCount) {
      this.applyDisplayMode();
      return;
    }
    const group = new THREE.Group();
    const cameras = new Map(this.cameras.map(camera => [camera.id, camera]));
    const meshed = new Uint8Array(this.points.length);
    const positions = this.cloud.geometry.attributes.position.array;
    const colors = this.cloud.geometry.attributes.color.array;
    const byPhoto = new Map();
    const loader = new THREE.TextureLoader();
    this.surfaceGroup = group;
    for (const patch of surface.groups) {
      if (!patch.indices.length) continue;
      const count = patch.vertices.length;
      const xyz = new Float32Array(count * 3);
      const rgb = new Float32Array(count * 3);
      const uv = new Float32Array(count * 2);
      for (let i = 0; i < count; i++) {
        const source = patch.vertices[i] * 3;
        xyz.set(positions.subarray(source, source + 3), i * 3);
        rgb.set(colors.subarray(source, source + 3), i * 3);
        uv[2 * i] = patch.uv[2 * i];
        uv[2 * i + 1] = 1 - patch.uv[2 * i + 1];
      }
      for (const local of patch.indices) meshed[patch.vertices[local]] = 1;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(xyz, 3));
      geometry.setAttribute('color', new THREE.BufferAttribute(rgb, 3));
      geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      geometry.setIndex(patch.indices);
      const material = new THREE.MeshBasicMaterial({
        vertexColors: true, side: THREE.DoubleSide, polygonOffset: true,
        polygonOffsetFactor: 1, polygonOffsetUnits: 1, toneMapped: false,
      });
      group.add(new THREE.Mesh(geometry, material));
      const camera = cameras.get(patch.cameraId);
      const url = camera && this.imageUrl?.(camera);
      if (url) {
        if (!byPhoto.has(url)) byPhoto.set(url, []);
        byPhoto.get(url).push(material);
      }
    }
    for (const [url, materials] of byPhoto) {
      const texture = loader.load(url, loaded => {
        if (this.disposed || this.surfaceGroup !== group) return;
        loaded.colorSpace = THREE.SRGBColorSpace;
        loaded.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
        for (const material of materials) {
          material.map = loaded;
          material.vertexColors = false;
          material.needsUpdate = true;
        }
        this.requestRender();
      }, undefined, () => this.requestRender());
      this.surfaceTextures.push(texture);
    }
    const loose = [];
    for (let i = 0; i < meshed.length; i++) if (!meshed[i]) loose.push(i);
    if (loose.length) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', this.cloud.geometry.attributes.position);
      geometry.setAttribute('color', this.cloud.geometry.attributes.color);
      geometry.setIndex(loose);
      this.looseCloud = new THREE.Points(geometry, this.cloud.material);
      this.scene.add(this.looseCloud);
    }
    this.scene.add(group);
    this.applyDisplayMode();
  }

  applyDisplayMode() {
    const surfaceVisible = this.displayMode === 'surface' && Boolean(this.surfaceGroup?.children.length);
    if (this.surfaceGroup) this.surfaceGroup.visible = surfaceVisible;
    if (this.cloud) this.cloud.visible = !surfaceVisible;
    if (this.looseCloud) this.looseCloud.visible = surfaceVisible;
    this.requestRender();
  }

  setDisplayMode(mode) {
    if (!['surface', 'points'].includes(mode)) throw new Error('未知的模型显示方式。');
    this.displayMode = mode;
    this.applyDisplayMode();
  }

  setPointSize(px) {
    const size = Number(px);
    if (!Number.isFinite(size) || size < 0) throw new Error('点直径需要使用非负像素数。');
    this.pointSize = size === 0 ? 0 : THREE.MathUtils.clamp(size, 1, 16);
    this.requestRender();
  }

  fit() {
    this.fitBounds(this.bounds, this.radius || 1);
  }

  fitCloud() {
    if (this.cloudBounds.isEmpty()) return this.fit();
    const extent = this.cloudBounds.getBoundingSphere(new THREE.Sphere()).radius;
    if (extent < 1e-8) return this.fit();
    this.fitBounds(this.cloudBounds, extent);
  }

  fitBounds(bounds, extent) {
    this.leavePhotoView(true);
    const center = bounds.getCenter(new THREE.Vector3());
    const radius = Math.max(extent, 1e-6);
    const { clientWidth, clientHeight } = this.container;
    const aspect = clientWidth && clientHeight ? clientWidth / clientHeight : 1;
    const halfAngle = Math.atan(Math.tan(asRadians(this.viewer.fov / 2)) * Math.min(1, aspect));
    const distance = 1.12 * radius / Math.sin(halfAngle);
    const direction = this.viewer.position.clone().sub(this.controls.target).normalize();
    this.controls.target.copy(center);
    this.viewer.position.copy(center).addScaledVector(direction, distance);
    this.controls.minDistance = radius / 10000;
    this.controls.maxDistance = radius * 1000;
    this.controls.update();
    this.requestRender();
  }

  setView(mode) {
    this.leavePhotoView(true);
    const directions = { perspective: PERSPECTIVE, top: new THREE.Vector3(0, 1, 0.000001), front: new THREE.Vector3(0, 0, 1) };
    const direction = directions[mode];
    if (!direction) throw new Error(`未知视图 ${mode}`);
    const distance = this.viewer.position.distanceTo(this.controls.target);
    this.viewer.position.copy(this.controls.target).addScaledVector(direction, distance);
    this.controls.update();
    this.requestRender();
  }

  toggleGrid(show) {
    this.grid.visible = Boolean(show);
    this.requestRender();
  }

  setPhotoView(cameraId) {
    if (cameraId == null) {
      this.leavePhotoView(false);
      return;
    }
    const source = this.cameras.find(camera => camera.id === cameraId);
    const frame = source && cameraFrame(source);
    if (!frame) {
      this.leavePhotoView(false);
      return;
    }
    if (!this.photoId) this.freePose = {position:this.viewer.position.clone(), target:this.controls.target.clone()};
    this.photoId = cameraId;
    this.photoFrame = frame;
    this.photoRect = null;
    if (this.container.clientWidth && this.container.clientHeight) this.render();
    else this.onPhotoViewChange?.({cameraId,rect:null});
  }

  leavePhotoView(keepPose) {
    if (!this.photoId) return;
    this.photoId = null;
    this.photoRect = null;
    this.photoPress = null;
    this.photoFrame = null;
    if (!keepPose) {
      this.viewer.position.copy(this.freePose.position);
      this.controls.target.copy(this.freePose.target);
    }
    this.freePose = null;
    this.viewer.updateProjectionMatrix();
    this.controls.update();
    for (const glyph of this.glyphs) glyph.visible = true;
    this.onPhotoViewChange?.({cameraId:null,rect:null});
    this.requestRender();
  }

  setPlaceMode(enabled) {
    if (enabled) this.leavePhotoView(true);
    this.placing = Boolean(enabled);
    this.renderer.domElement.style.cursor = this.placing || this.pickMode !== 'orbit' ? 'crosshair' : 'grab';
    this.overlay.style.visibility = this.placing ? 'hidden' : '';
  }

  setPickMode(mode) {
    if (!['orbit', 'inspect', 'measure'].includes(mode)) throw new Error('未知的点选方式。');
    if (mode === this.pickMode) return;
    this.pickMode = mode;
    this.clearSelection();
    for (const {element} of this.labels) {
      element.style.pointerEvents = mode === 'orbit' ? 'auto' : 'none';
      element.tabIndex = mode === 'orbit' ? 0 : -1;
    }
    const canvas = this.renderer.domElement;
    canvas.setAttribute('aria-label', mode === 'orbit' ? '三维场景，可使用方向键平移视图' :
      '三维场景，可单击模型选取空间点，或使用方向键平移后按 Enter 选取视图中心的空间点');
    this.setPlaceMode(this.placing);
  }

  clearSelection() {
    this.selectedPoints = [];
    this.showSelection();
  }

  showSelection() {
    for (const {element} of this.selectionLabels) element.remove();
    this.selectionLabels = [];
    this.annotations.clear();
    if (this.measurement) {
      release(this.measurement);
      this.measurement = null;
    }
    const positions = this.selectedPoints.map(p => vector(p.xyz));
    const distanceMeters = positions.length === 2 ? positions[0].distanceTo(positions[1]) : null;
    if (distanceMeters !== null) {
      this.measurement = lineSegments(positions, '#ffda82');
      this.measurement.material.depthTest = false;
      this.measurement.material.depthWrite = false;
      this.measurement.renderOrder = 10;
      this.annotations.add(this.measurement);
    }
    this.selectedPoints.forEach((point, i) => {
      const position = positions[i];
      const name = this.pickMode === 'measure' ? ['A','B'][i] : '●';
      const element = makeLabel(this.overlay, name, '#222d30', () => {
        this.leavePhotoView(true);
        const change = position.clone().sub(this.controls.target);
        this.viewer.position.add(change);
        this.controls.target.copy(position);
        this.controls.update();
        this.requestRender();
      });
      element.title = '以空间点 ' + (point.index + 1) + ' 为旋转中心';
      element.setAttribute('aria-label', element.title);
      element.dataset.pointIndex = String(point.index);
      Object.assign(element.style, {background: '#ffda82', border: '2px solid #29343b', borderRadius: '50%',
        width: '22px', minHeight: '22px', height: '22px', padding: '0', boxSizing: 'border-box', zIndex: '1'});
      this.selectionLabels.push({element, position});
    });
    this.onSelection?.({mode: this.pickMode, points: [...this.selectedPoints], distanceMeters});
    this.requestRender();
  }

  pickAt(clientX, clientY, tolerance) {
    if (!this.pickCloud) return;
    const canvas = this.renderer.domElement;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    this.render();
    const ratio = canvas.width / rect.width;
    const x = (clientX - rect.left) * ratio;
    const y = (clientY - rect.top) * canvas.height / rect.height;
    if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return;
    if (this.photoRect) {
      const p = this.photoRect, lx = x / ratio, ly = y / ratio;
      if (lx < p.left || lx >= p.left + p.width || ly < p.top || ly >= p.top + p.height) return;
    }
    const radius = tolerance * ratio;
    const margin = Math.ceil(radius + this.cloud.material.size * ratio / 2 + 2);
    const left = Math.max(0, Math.floor(x) - margin), top = Math.max(0, Math.floor(y) - margin);
    const width = Math.min(canvas.width, Math.ceil(x) + margin + 1) - left;
    const height = Math.min(canvas.height, Math.ceil(y) + margin + 1) - top;
    const viewer = this.viewer.clone();
    const crop = new THREE.Matrix4().set(
      canvas.width / width, 0, 0, (canvas.width - width - 2 * left) / width,
      0, canvas.height / height, 0, (2 * top + height - canvas.height) / height,
      0, 0, 1, 0, 0, 0, 0, 1);
    viewer.projectionMatrix.premultiply(crop);
    viewer.projectionMatrixInverse.copy(viewer.projectionMatrix).invert();
    const renderer = this.renderer;
    const previousTarget = renderer.getRenderTarget();
    const previousColor = renderer.getClearColor(new THREE.Color());
    const previousAlpha = renderer.getClearAlpha(), previousAutoClear = renderer.autoClear;
    const visibleCloud = this.cloud.visible, visibleLoose = this.looseCloud?.visible;
    const pixels = new Uint8Array(width * height * 4);
    this.pickTarget.setSize(width, height);
    try {
      this.cloud.visible = false;
      if (this.looseCloud) this.looseCloud.visible = false;
      this.annotations.visible = false;
      renderer.setRenderTarget(this.pickTarget);
      renderer.setClearColor(0, 0);
      renderer.autoClear = true;
      renderer.render(this.scene, viewer);
      // 保留网格、实体和照片表面的深度，遮挡后方的点编号。
      renderer.clear(true, false, false);
      renderer.autoClear = false;
      this.pickMaterial.uniforms.diameter.value = this.cloud.material.size * renderer.getPixelRatio();
      renderer.render(this.pickScene, viewer);
      renderer.readRenderTargetPixels(this.pickTarget, 0, 0, width, height, pixels);
    } finally {
      this.cloud.visible = visibleCloud;
      if (this.looseCloud) this.looseCloud.visible = visibleLoose;
      this.annotations.visible = true;
      renderer.setRenderTarget(previousTarget);
      renderer.setClearColor(previousColor, previousAlpha);
      renderer.autoClear = previousAutoClear;
    }
    let nearest = -1, best = radius * radius;
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) {
        const offset = 4 * (row * width + col);
        if (!pixels[offset + 3]) continue;
        const dx = left + col + 0.5 - x, dy = top + height - row - 0.5 - y;
        const squared = dx * dx + dy * dy;
        if (squared > best) continue;
        best = squared;
        nearest = (pixels[offset] | pixels[offset + 1] << 8 | pixels[offset + 2] << 16) - 1;
      }
    }
    if (nearest < 0 || nearest >= this.points.length) return;
    const selected = {index: nearest, xyz: this.points[nearest].xyz, rgb: this.points[nearest].rgb};
    if (this.points[nearest].referenceOrigin) selected.referenceOrigin = true;
    if (this.pickMode === 'measure' && this.selectedPoints.length === 1) {
      if (this.selectedPoints[0].index === nearest) return;
      this.selectedPoints.push(selected);
    } else this.selectedPoints = [selected];
    this.showSelection();
  }

  clickViewport(event) {
    const start = this.press;
    this.press = null;
    if (!start || !event.isPrimary || Math.hypot(event.clientX - start[0], event.clientY - start[1]) > 4) return;
    if (!this.placing && this.pickMode !== 'orbit') {
      this.pickAt(event.clientX, event.clientY, event.pointerType === 'touch' ? 7 : 3);
      return;
    }
    const rect = this.renderer.domElement.getBoundingClientRect();
    const pointer = new THREE.Vector2(2 * (event.clientX - rect.left) / rect.width - 1,
      1 - 2 * (event.clientY - rect.top) / rect.height);
    this.raycaster.setFromCamera(pointer, this.viewer);
    if (this.placing) {
      const position = this.raycaster.ray.intersectPlane(FLOOR, new THREE.Vector3());
      if (position) this.onPlace?.(position.toArray());
      return;
    }
    const distance = this.viewer.position.distanceTo(this.controls.target);
    this.raycaster.params.Line.threshold = distance * Math.tan(asRadians(this.viewer.fov / 2)) * 8 / rect.height;
    const hit = this.raycaster.intersectObjects(this.glyphs.filter(glyph => glyph.visible), true)
      .find(intersection => !intersection.object.userData.referenceGuide);
    if (hit) this.onSelect?.(hit.object.parent.userData.cameraId);
  }

  render() {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (!width || !height) return;
    if (width !== this.width || height !== this.height) {
      this.width = width;
      this.height = height;
      this.renderer.setSize(width, height, false);
      this.viewer.aspect = width / height;
    }
    const photo = this.photoFrame;
    if (photo) {
      this.viewer.position.copy(photo.center);
      const rotation = new THREE.Matrix4().makeBasis(photo.right, photo.down.clone().negate(), photo.forward.clone().negate());
      this.viewer.quaternion.setFromRotationMatrix(rotation);
      const cloudDepth = this.cloudBounds.isEmpty() ? 0 :
        this.cloudBounds.getCenter(new THREE.Vector3()).sub(photo.center).dot(photo.forward);
      this.controls.target.copy(photo.center).addScaledVector(photo.forward, cloudDepth > 0 ? cloudDepth : photo.focusDistance);
    }
    const distance = this.viewer.position.distanceTo(this.controls.target);
    let front = 0, back = distance;
    if (!this.depthBounds.isEmpty()) {
      const direction = this.controls.target.clone().sub(this.viewer.position).normalize();
      const center = this.depthBounds.getCenter(new THREE.Vector3()).sub(this.viewer.position);
      const half = this.depthBounds.getSize(new THREE.Vector3()).multiplyScalar(0.5);
      const span = Math.abs(direction.x) * half.x + Math.abs(direction.y) * half.y + Math.abs(direction.z) * half.z;
      const middle = center.dot(direction);
      front = middle - span;
      back = middle + span;
    }
    this.viewer.near = Math.max(1e-8, distance / 2500, Math.min(0.75 * front, distance * 0.15));
    this.viewer.far = Math.max(1.1 * back, distance * 30, (this.radius || 1) * 8);
    this.viewer.updateProjectionMatrix();
    if (photo) {
      const scale = Math.min(width / photo.width, height / photo.height);
      const w = photo.width * scale, h = photo.height * scale;
      const left = (width - w) / 2, top = (height - h) / 2;
      const cx = left + (photo.cx + 0.5) * scale, cy = top + (photo.cy + 0.5) * scale;
      const n = this.viewer.near, fx = photo.fx * scale, fy = photo.fy * scale;
      this.viewer.projectionMatrix.makePerspective(-cx*n/fx, (width-cx)*n/fx,
        cy*n/fy, -(height-cy)*n/fy, n, this.viewer.far);
      this.viewer.projectionMatrixInverse.copy(this.viewer.projectionMatrix).invert();
      const prev = this.photoRect;
      if (!prev || prev.width !== w || prev.height !== h || prev.left !== left || prev.top !== top) {
        this.photoRect = {left, top, width:w, height:h};
        this.onPhotoViewChange?.({cameraId:this.photoId, rect:{...this.photoRect}});
      }
      for (const glyph of this.glyphs) glyph.visible = glyph.userData.cameraId !== this.photoId;
    }
    const desiredSpacing = 2 * distance * Math.tan(asRadians(this.viewer.fov / 2)) * 36 / height;
    const decade = 10 ** Math.floor(Math.log10(desiredSpacing));
    const factor = desiredSpacing / decade;
    const spacing = (factor > 5 ? 10 : factor > 2 ? 5 : factor > 1 ? 2 : 1) * decade;
    this.grid.scale.setScalar(spacing);
    this.grid.position.set(Math.round(this.controls.target.x / spacing) * spacing, -spacing * 0.002,
      Math.round(this.controls.target.z / spacing) * spacing);
    this.axes.scale.setScalar(spacing * 2);
    if (this.cloud) {
      const sphere = this.cloudBounds.getBoundingSphere(new THREE.Sphere());
      const depth = Math.max(this.viewer.position.distanceTo(sphere.center), this.viewer.near);
      const diameter = sphere.radius * height / (depth * Math.tan(asRadians(this.viewer.fov / 2)));
      const adaptive = 0.95 * diameter / Math.sqrt(this.points.length);
      this.cloud.material.size = this.cloudReference && this.points.length === 1 ? 9 :
        this.pointSize || THREE.MathUtils.clamp(adaptive, 2, 8);
    }
    const crop = this.photoRect;
    if (crop) {
      this.renderer.clear();
      this.renderer.setScissor(crop.left, height - crop.top - crop.height, crop.width, crop.height);
      this.renderer.setScissorTest(true);
    }
    this.renderer.render(this.scene, this.viewer);
    if (crop) this.renderer.setScissorTest(false);
    const projected = new THREE.Vector3();
    const placeLabel = (element, position, scale, dx, dy) => {
      projected.copy(position).multiplyScalar(scale).project(this.viewer);
      const u = (projected.x*0.5+0.5)*width, v = (0.5-projected.y*0.5)*height;
      const visible = Math.abs(projected.x) <= 1 && Math.abs(projected.y) <= 1 && Math.abs(projected.z) <= 1 &&
        (!crop || (u>=crop.left && u<=crop.left+crop.width && v>=crop.top && v<=crop.top+crop.height));
      element.hidden = !visible;
      if (!visible) return;
      const x = u + dx, y = v + dy;
      element.style.transform = `translate(${Math.round(x)}px,${Math.round(y)}px)`;
    };
    for (const label of this.axisLabels) placeLabel(label.element, label.position, spacing * 2.1, -3, -8);
    for (const label of this.selectionLabels) placeLabel(label.element, label.position, 1, -11, -11);
    // 已选相机优先占用标注位置，近距离的相机仍可通过视锥或侧栏选取。
    const occupied = [];
    if (this.referenceOrigin) {
      placeLabel(this.referenceLabel, this.referenceOrigin, 1, 12, -11);
      if (!this.referenceLabel.hidden) {
        const node = this.referenceLabel;
        const u = (projected.x + 1) * width / 2, v = (1 - projected.y) * height / 2;
        const left = Math.max(2, u + 12 + node.offsetWidth < width ? u + 12 : u - node.offsetWidth - 12);
        const top = THREE.MathUtils.clamp(v - node.offsetHeight / 2, 2, Math.max(2, height - node.offsetHeight - 2));
        node.style.transform = `translate(${left}px,${top}px)`;
        node.firstElementChild.style.left = (u - left) + 'px';
        node.firstElementChild.style.top = (v - top) + 'px';
        occupied.push(node.getBoundingClientRect());
      }
    }
    for (const label of [...this.labels].sort((a, b) => Number(b.selected) - Number(a.selected))) {
      if (this.photoId === label.element.dataset.cameraId) {
        label.element.hidden = true;
        continue;
      }
      placeLabel(label.element, label.position, 1, 7, -25);
      if (label.element.hidden) continue;
      const bounds = label.element.getBoundingClientRect();
      const overlaps = occupied.some(prev => bounds.left < prev.right && prev.left < bounds.right && bounds.top < prev.bottom && prev.top < bounds.bottom);
      if (overlaps) label.element.hidden = true;
      else occupied.push(bounds);
    }
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    this.events.abort();
    this.controls.dispose();
    this.pickTarget.dispose();
    this.pickMaterial.dispose();
    for (const texture of this.surfaceTextures) texture.dispose();
    for (const child of [...this.scene.children]) release(child);
    this.renderer.dispose();
    this.renderer.domElement.remove();
    this.overlay.remove();
  }
}
