import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const UP = new THREE.Vector3(0, 1, 0);
const FLOOR = new THREE.Plane(UP, 0);
const PERSPECTIVE = new THREE.Vector3(0.9, 0.68, 1.4).normalize();
const CAMERA_COLOR = '#8fabbc';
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

function cameraGlyph(camera, depth, color, selected) {
  const center = vector(camera.position);
  const forward = vector(camera.target).sub(center).normalize();
  if (forward.lengthSq() === 0) return null;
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
  const glyph = new THREE.Group();
  glyph.position.copy(center);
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
  glyph.userData.cameraId = camera.id;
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
    element.addEventListener('click', onSelect);
  }
  container.append(element);
  return element;
}

export class SceneViewport {
  constructor(container, { onSelect, onPlace } = {}) {
    this.container = container;
    this.onSelect = onSelect;
    this.onPlace = onPlace;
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
    this.scene = new THREE.Scene();
    this.viewer = new THREE.PerspectiveCamera(42, 1, 0.01, 10000);
    this.viewer.position.copy(PERSPECTIVE).multiplyScalar(7);
    this.controls = new OrbitControls(this.viewer, canvas);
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
    this.raycaster = new THREE.Raycaster();
    this.events = new AbortController();
    const options = { signal: this.events.signal };
    canvas.addEventListener('pointerdown', event => {
      this.press = event.isPrimary && event.button === 0 ? [event.clientX, event.clientY] : null;
    }, options);
    canvas.addEventListener('pointercancel', () => { this.press = null; }, options);
    canvas.addEventListener('pointerup', event => this.clickViewport(event), options);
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

  update(cameras, points, selectedId) {
    const firstCamera = !this.cameras.length && cameras.length;
    const newCloud = points !== this.points && points?.length;
    this.cameras = cameras;
    this.selectedId = selectedId;
    if (points !== this.points) this.setCloud(points);
    this.bounds.copy(this.cloudBounds);
    for (const cam of cameras) this.bounds.expandByPoint(vector(cam.position));
    // 相机编辑时将观察目标纳入取景，得到点云后使用照片实际覆盖的空间。
    if (this.cloudBounds.isEmpty()) {
      for (const cam of cameras) this.bounds.expandByPoint(vector(cam.target));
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
      const subjectDistance = vector(cam.position).distanceTo(vector(cam.target));
      const depth = Math.min(this.radius * 0.22, subjectDistance * 0.28);
      const glyph = cameraGlyph(cam, depth, color, selected);
      if (!glyph) continue;
      this.scene.add(glyph);
      this.glyphs.push(glyph);
      const element = makeLabel(this.overlay, cam.name, color, () => this.onSelect?.(cam.id));
      element.dataset.cameraId = cam.id;
      element.setAttribute('aria-pressed', String(selected));
      this.labels.push({ position: glyph.position, element, selected });
    }
    if (firstCamera || newCloud) this.fit();
    this.requestRender();
  }

  setCloud(points) {
    this.points = points;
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
    this.cloud = new THREE.Points(geometry, new THREE.PointsMaterial({
      size: 2.5, sizeAttenuation: false, vertexColors: true,
    }));
    this.scene.add(this.cloud);
  }

  fit() {
    const center = this.bounds.getCenter(new THREE.Vector3());
    const radius = Math.max(this.radius || 1, 1e-6);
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

  setPlaceMode(enabled) {
    this.placing = Boolean(enabled);
    this.renderer.domElement.style.cursor = this.placing ? 'crosshair' : 'grab';
    this.overlay.style.visibility = this.placing ? 'hidden' : '';
  }

  clickViewport(event) {
    const start = this.press;
    this.press = null;
    if (!start || !event.isPrimary || Math.hypot(event.clientX - start[0], event.clientY - start[1]) > 4) return;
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
    const hit = this.raycaster.intersectObjects(this.glyphs, true)[0];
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
    const distance = this.viewer.position.distanceTo(this.controls.target);
    this.viewer.near = Math.max(distance / 20000, 1e-8);
    this.viewer.far = Math.max(distance * 30, (this.radius || 1) * 8);
    this.viewer.updateProjectionMatrix();
    const desiredSpacing = 2 * distance * Math.tan(asRadians(this.viewer.fov / 2)) * 36 / height;
    const decade = 10 ** Math.floor(Math.log10(desiredSpacing));
    const factor = desiredSpacing / decade;
    const spacing = (factor > 5 ? 10 : factor > 2 ? 5 : factor > 1 ? 2 : 1) * decade;
    this.grid.scale.setScalar(spacing);
    this.grid.position.set(Math.round(this.controls.target.x / spacing) * spacing, -spacing * 0.002,
      Math.round(this.controls.target.z / spacing) * spacing);
    this.axes.scale.setScalar(spacing * 2);
    this.renderer.render(this.scene, this.viewer);
    const projected = new THREE.Vector3();
    const placeLabel = (element, position, scale, dx, dy) => {
      projected.copy(position).multiplyScalar(scale).project(this.viewer);
      const visible = Math.abs(projected.x) <= 1 && Math.abs(projected.y) <= 1 && Math.abs(projected.z) <= 1;
      element.hidden = !visible;
      if (!visible) return;
      const x = (projected.x * 0.5 + 0.5) * width + dx;
      const y = (-projected.y * 0.5 + 0.5) * height + dy;
      element.style.transform = `translate(${Math.round(x)}px,${Math.round(y)}px)`;
    };
    for (const label of this.axisLabels) placeLabel(label.element, label.position, spacing * 2.1, -3, -8);
    // 已选相机优先占用标注位置，近距离的相机仍可通过视锥或侧栏选取。
    const occupied = [];
    for (const label of [...this.labels].sort((a, b) => Number(b.selected) - Number(a.selected))) {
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
    for (const child of [...this.scene.children]) release(child);
    this.renderer.dispose();
    this.renderer.domElement.remove();
    this.overlay.remove();
  }
}
