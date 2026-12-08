import {Matrix3, Vector3} from '../vendor/build/three.core.min.js';

function finiteVector(v, length) {
  return Array.isArray(v) && v.length === length && v.every(Number.isFinite);
}

function matrix(rows) {
  return Array.isArray(rows) && rows.length === 3 && rows.every(row => finiteVector(row, 3))
    ? new Matrix3().set(...rows.flat()) : null;
}

function spotRay(photo, solution) {
  const k = matrix(solution.K), rotation = matrix(solution.R);
  if (!k || !rotation || k.determinant() <= 0 || !finiteVector(solution.t, 3)) return null;
  const [u, v] = photo.spot;
  const inverseRotation = rotation.clone().transpose();
  const ray = new Vector3(u, v, 1).applyMatrix3(k.clone().invert()).applyMatrix3(inverseRotation).normalize();
  const translation = new Vector3().fromArray(solution.t);
  const center = translation.clone().applyMatrix3(inverseRotation).negate();
  return {center, ray, k, rotation, translation};
}

export function locateSpot(photos, views) {
  if (photos?.length !== 2 || !photos.every(p => views?.[p.id]?.solution?.ok)) return null;
  const photoIds = photos.map(p => p.id);
  if (photoIds[0] === photoIds[1]) return {ok:false, reason:'亮斑定位需要两个不同的相机视角。'};
  const rays = [];
  const usedAsControl = [];
  for (const photo of photos) {
    const {points, solution} = views[photo.id];
    if (!finiteVector(photo.spot, 2) || ![photo.width,photo.height].every(n => Number.isInteger(n) && n > 0) ||
        photo.spot.some((v, i) => v < 0 || v > (i ? photo.height : photo.width) - 1)) {
      return {ok:false, reason:'亮斑像素未落在原照片范围内。', photoIds};
    }
    const view = spotRay(photo, solution);
    if (!view) return {ok:false, reason:'相机配准的内参或外参不完整。', photoIds};
    rays.push(view);
    const controls = [...(solution.inliers || []), ...(solution.checkIndices || [])];
    if (controls.some(i => points?.[i]?.uv &&
        Math.hypot(points[i].uv[0]-photo.spot[0], points[i].uv[1]-photo.spot[1]) <= 1)) {
      usedAsControl.push(photo.id);
    }
  }
  const [a,b] = rays;
  const baseline = b.center.clone().sub(a.center);
  const frame = {photoIds, usedAsControl, coordinateFrame:'GLB world', unit:'meter'};
  if (!baseline.lengthSq()) return {ok:false, reason:'两个相机光心重合，无法确定亮斑深度。', ...frame};
  const cross = a.ray.clone().cross(b.ray);
  const sine = cross.length(), cosine = a.ray.dot(b.ray);
  const angleDeg = Math.atan2(sine, Math.abs(cosine)) * 180 / Math.PI;
  if (angleDeg < 1.5) return {ok:false, reason:'两条亮斑射线的有效夹角小于 1.5°，深度难以确定。', angleDeg, ...frame};
  const projectedA = baseline.dot(a.ray), projectedB = baseline.dot(b.ray);
  const lengths = [(projectedA - cosine * projectedB)/(sine*sine), (cosine*projectedA - projectedB)/(sine*sine)];
  if (lengths.some(s => s <= 0)) return {ok:false, reason:'亮斑射线的最近点位于相机后方。', angleDeg, ...frame};
  const closest = rays.map((v,i) => v.center.clone().addScaledVector(v.ray, lengths[i]));
  const gapMeters = closest[0].distanceTo(closest[1]);
  const point = closest[0].clone().lerp(closest[1], .5);
  const projectedUv = [];
  for (const camera of rays) {
    const cv = point.clone().applyMatrix3(camera.rotation).add(camera.translation);
    if (cv.z <= 0) return {ok:false, reason:'亮斑交会位置在相机后方。', angleDeg, gapMeters, ...frame};
    const pixel = cv.applyMatrix3(camera.k);
    projectedUv.push([pixel.x/pixel.z, pixel.y/pixel.z]);
  }
  const errorsPx = photos.map((p,i) => Math.hypot(projectedUv[i][0]-p.spot[0], projectedUv[i][1]-p.spot[1]));
  const metrics = {angleDeg, gapMeters, errorsPx, projectedUv, ...frame};
  if (errorsPx.some((error,i) => !Number.isFinite(error) || error > Math.max(4, Math.min(9, 0.002*Math.hypot(photos[i].width,photos[i].height))))) {
    return {ok:false, reason:'交会位置的重投影偏离已标记亮斑，请核对相机配准和亮斑像素。', ...metrics};
  }
  return {ok:true, xyz:point.toArray(), ...metrics};
}
