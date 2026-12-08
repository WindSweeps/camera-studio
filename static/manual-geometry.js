import { MathUtils, Vector3 } from './vendor/build/three.core.min.js';

const worldUp = new Vector3(0, 1, 0);
const failure = reason => ({ok: false, reason});

function finiteVector(value, length) {
  return (Array.isArray(value) || ArrayBuffer.isView(value)) &&
    value.length === length && value.every(Number.isFinite);
}

function rightAtZeroRoll(forward) {
  const right = new Vector3().crossVectors(forward, worldUp);
  if (right.lengthSq() < 1e-16) right.set(1, 0, 0).addScaledVector(forward, -forward.x);
  return right.normalize();
}

function observation(camera, uv) {
  if (!camera || !finiteVector(camera.position, 3) || !finiteVector(camera.target, 3)) {
    return failure('相机位置与注视点需要完整的世界坐标。');
  }
  if (camera.fovUnknown) return failure('该相机的视场角未知，请填写视场角或镜头内参后再计算像素射线。');
  const {width, height} = camera;
  if (!Number.isInteger(width) || !Number.isInteger(height) || Math.min(width, height) <= 0) {
    return failure('缺少照片的有效像素尺寸。');
  }
  if (!finiteVector(uv, 2) || uv[0] < -0.5 || uv[1] < -0.5 ||
      uv[0] >= width - 0.5 || uv[1] >= height - 0.5) {
    return failure('选点超出照片范围，请在原图上重新标记。');
  }
  let intrinsic = camera.intrinsic;
  if (intrinsic == null) {
    const {fov, fovAxis = 'horizontal'} = camera;
    if (!Number.isFinite(fov) || fov <= 0 || fov >= 180 || !['horizontal', 'vertical'].includes(fovAxis)) {
      return failure('请填写有效的相机视场角和视场方向。');
    }
    const extent = fovAxis === 'vertical' ? height : width;
    const focal = extent / (2 * Math.tan(MathUtils.degToRad(fov / 2)));
    intrinsic = {fx:focal, fy:focal, cx:(width - 1) / 2, cy:(height - 1) / 2};
  }
  const {fx, fy, cx, cy} = intrinsic;
  const roll = camera.roll ?? 0;
  if (![fx, fy, cx, cy, roll].every(Number.isFinite) || Math.min(fx, fy) <= 0) {
    return failure('请检查相机焦距、主点像素坐标和滚转角。');
  }
  const center = new Vector3().fromArray(camera.position);
  const forward = new Vector3().fromArray(camera.target).sub(center);
  const focusDistance = forward.length();
  if (!focusDistance) return failure('相机位置与注视点重合，无法确定朝向。');
  forward.divideScalar(focusDistance);
  const right = rightAtZeroRoll(forward).applyAxisAngle(forward, MathUtils.degToRad(roll));
  const down = new Vector3().crossVectors(forward, right).normalize();
  const ray = forward.clone().addScaledVector(right, (uv[0] - cx) / fx)
    .addScaledVector(down, (uv[1] - cy) / fy).normalize();
  return {ok:true, center, forward, right, down, ray, focusDistance, intrinsic, uv, width, height};
}

export function aimCameraAtReference(camera, uv, reference = [0, 0, 0]) {
  const view = observation(camera, uv);
  if (!view.ok) return view;
  if (!finiteVector(reference, 3)) return failure('参考点需要三个有限的世界坐标。');
  const direction = new Vector3().fromArray(reference).sub(view.center);
  if (!direction.lengthSq()) return failure('相机光心与参考点重合，无法确定拍摄方向。');
  direction.normalize();
  const axis = new Vector3().crossVectors(view.ray, direction);
  const sine = axis.length(), cosine = view.ray.dot(direction);
  const angle = Math.atan2(sine, cosine);
  if (sine > 1e-14) {
    axis.divideScalar(sine);
  } else if (cosine < 0) {
    // 正好反向时有无穷多条最短旋转路径；选择最能保留原画面上方的旋转轴。
    axis.copy(view.down).negate().addScaledVector(view.ray, view.down.dot(view.ray)).normalize();
  } else {
    return {ok:true, target:Array.from(camera.target), roll:camera.roll ?? 0};
  }
  const forward = view.forward.clone().applyAxisAngle(axis, angle).normalize();
  const right = view.right.clone().applyAxisAngle(axis, angle);
  const zeroRight = rightAtZeroRoll(forward);
  const zeroDown = new Vector3().crossVectors(forward, zeroRight);
  const roll = MathUtils.radToDeg(Math.atan2(right.dot(zeroDown), right.dot(zeroRight)));
  const target = view.center.clone().addScaledVector(forward, view.focusDistance).toArray();
  return {ok:true, target, roll};
}

function reprojectionError(view, point) {
  const offset = point.clone().sub(view.center);
  const depth = offset.dot(view.forward);
  if (depth <= 0) return Infinity;
  const {fx, fy, cx, cy} = view.intrinsic;
  const u = cx + fx * offset.dot(view.right) / depth;
  const v = cy + fy * offset.dot(view.down) / depth;
  return Math.hypot(u - view.uv[0], v - view.uv[1]);
}

export function triangulateObservationPair(cameraA, uvA, cameraB, uvB) {
  const a = observation(cameraA, uvA);
  if (!a.ok) return a;
  const b = observation(cameraB, uvB);
  if (!b.ok) return b;
  if (cameraA.id != null && cameraA.id === cameraB.id) return failure('请选用两个不同的相机视角。');
  const baseline = b.center.clone().sub(a.center);
  if (!baseline.lengthSq()) return failure('两个相机的位置重合，无法测量深度。');
  const cosine = a.ray.dot(b.ray);
  const sine = new Vector3().crossVectors(a.ray, b.ray).length();
  const angleDeg = MathUtils.radToDeg(Math.atan2(sine, Math.abs(cosine)));
  if (angleDeg < 1.5) {
    return {ok:false, angleDeg, reason:'两条观测射线的有效夹角小于 1.5°，请选用拍摄位置间距更大的视角。'};
  }
  // 求两条射线上距离最近的位置，将连接它们的线段中点作为空间点。
  const projectionA = baseline.dot(a.ray), projectionB = baseline.dot(b.ray);
  const lengthA = (projectionA - cosine * projectionB) / (sine * sine);
  const lengthB = (cosine * projectionA - projectionB) / (sine * sine);
  if (Math.min(lengthA, lengthB) <= 0) {
    return {ok:false, angleDeg, reason:'射线的最近点在相机后方，请检查对应像素和相机朝向。'};
  }
  const point = a.center.clone().addScaledVector(a.ray, lengthA)
    .lerp(b.center.clone().addScaledVector(b.ray, lengthB), 0.5);
  const views = [a, b];
  const errorsPx = views.map(view => reprojectionError(view, point));
  const consistent = errorsPx.every((error, i) => {
    const {width,height} = views[i];
    const tolerance = MathUtils.clamp(0.002 * Math.hypot(width,height), 4, 9);
    return Number.isFinite(error) && error <= tolerance;
  });
  if (!consistent) {
    return {ok:false, angleDeg, errorsPx, reason:'重投影偏离标记位置，请核对同一处细节以及两台相机的标定。'};
  }
  return {ok:true, xyz:point.toArray(), angleDeg, errorsPx};
}
