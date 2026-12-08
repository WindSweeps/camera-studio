import math

import cv2
import numpy as np


def failure(code, reason, **details):
    return {"ok": False, "code": code, "reason": reason, **details}


def intrinsics(f, width, height):
    return np.array([[f, 0, (width - 1) / 2], [0, f, (height - 1) / 2], [0, 0, 1.0]])


def horizontal_angle(f, width):
    return math.degrees(2 * math.atan(width / (2 * f)))


def projection(xyz, r, t, k):
    uv, _ = cv2.projectPoints(xyz, r, t, k, None)
    rotation = cv2.Rodrigues(r)[0]
    depth = xyz @ rotation[2] + t.ravel()[2]
    return uv.reshape(-1, 2), depth


def shape_issue(xyz, uv, width, height, free_focal):
    s = np.linalg.svd(xyz - xyz.mean(axis=0), compute_uv=False)
    if s[0] <= 0 or s[1] < 0.018 * s[0]:
        return failure("collinear", "CAD 标记集中在一条直线上，请增加横向分布的标记。")
    if free_focal and s[2] < 0.012 * s[0]:
        return failure("planar", "当前 CAD 点的深度分布过小，未知视场角下无法可靠注册。请加入不同深度的细节，或填写独立标定的水平视场角。")
    hull = cv2.convexHull(np.asarray(uv, np.float32))
    if cv2.contourArea(hull) < max(70.0, width * height * 0.0006):
        return failure("image_spread", "标记在照片上太集中，请选择在画面中分散的细节。")
    return None


def score_pose(xyz, uv, r, t, k, tolerance):
    predicted, depth = projection(xyz, r, t, k)
    errors = np.linalg.norm(uv - predicted, axis=1)
    errors[(depth <= 0) | ~np.isfinite(errors)] = np.inf
    return np.mean(np.minimum(errors / tolerance, 1.0) ** 2), errors


def refine_at_focal(xyz, uv, r, t, f, width, height):
    k = intrinsics(f, width, height)
    r, t = cv2.solvePnPRefineLM(xyz, uv, k, None, r.copy(), t.copy())
    projected, depth = projection(xyz, r, t, k)
    cost = np.mean(np.sum((uv - projected) ** 2, axis=1))
    if np.any(depth <= 0) or not np.isfinite(cost):
        cost = np.inf
    return cost, r, t, f


def refine_focal(xyz, uv, r, t, f, width, height, bounds):
    if bounds is None:
        return refine_at_focal(xyz, uv, r, t, f, width, height)
    # 每个候选焦距都重新优化六个外参，使一维搜索测量焦距与位姿之间的耦合。
    lo = max(math.log(bounds[0]), math.log(f) - 0.8)
    hi = min(math.log(bounds[1]), math.log(f) + 0.8)
    ratio = (math.sqrt(5) - 1) / 2
    def evaluate(log_focal):
        return refine_at_focal(xyz, uv, r, t, math.exp(log_focal), width, height)
    left, right = hi - ratio * (hi - lo), lo + ratio * (hi - lo)
    a, b = evaluate(left), evaluate(right)
    for _ in range(24):
        if a[0] <= b[0]:
            hi, right, b = right, left, a
            left = hi - ratio * (hi - lo)
            a = evaluate(left)
        else:
            lo, left, a = left, right, b
            right = lo + ratio * (hi - lo)
            b = evaluate(right)
    return min([a, b, evaluate(math.log(f))], key=lambda x: x[0])


def focal_interval(xyz, r, t, k, width, rms):
    # 投影 Jacobian 先去掉六个外参可以解释的变化；一像素为未知手工点击误差的下限。
    _, jac = cv2.projectPoints(xyz, r, t, k, None)
    pose_jac = jac[:, :6]
    focal_jac = k[0, 0] * (jac[:, 6] + jac[:, 7])
    residual = focal_jac - pose_jac @ np.linalg.lstsq(pose_jac, focal_jac, rcond=None)[0]
    sigma = max(1.0, rms * math.sqrt(len(xyz) / (2 * len(xyz) - 7)))
    half_width = 1.96 * sigma / max(1e-12, np.linalg.norm(residual))
    if half_width > 5:
        return [0.0, 180.0], False
    focal_ratio = math.exp(half_width)
    interval = [horizontal_angle(k[0, 0] * focal_ratio, width),
                horizontal_angle(k[0, 0] / focal_ratio, width)]
    return interval, focal_ratio <= 1.4


def select_checks(points, uv):
    explicit = [i for i, p in enumerate(points) if p.get("role") == "check"]
    if explicit:
        return np.asarray(explicit, dtype=int)
    # 在拟合前按照片横向主轴分层留出，所有焦距搜索、内点筛选和细化都不读取留出点。
    centered = uv - uv.mean(axis=0)
    axis = np.linalg.svd(centered, full_matrices=False)[2][0]
    order = np.argsort(centered @ axis, kind="stable")
    count = max(2, len(points) // 5)
    return np.sort(order[((np.arange(count) + 0.5) * len(points) / count).astype(int)])


def register_camera(payload):
    if not isinstance(payload, dict):
        return failure("invalid_input", "需要包含照片尺寸和对应点的对象。")
    w, h = payload.get("width"), payload.get("height")
    if type(w) is not int or type(h) is not int or min(w, h) < 2:
        return failure("image_size", "请提供照片原始像素宽度和高度。")
    points = payload.get("points")
    if not isinstance(points, list) or len(points) < 8:
        return failure("too_few", "每张照片至少需要 8 个不同对应点，其中至少 6 个用于拟合、2 个用于独立检查。")
    if any(not isinstance(p, dict) or p.get("role", "fit") not in ("fit", "check") for p in points):
        return failure("invalid_input", "请检查对应点及其用途。")
    try:
        xyz = np.asarray([p.get("xyz") for p in points], np.float64)
        uv = np.asarray([p.get("uv") for p in points], np.float64)
    except (TypeError, ValueError, OverflowError):
        return failure("invalid_input", "每个对应点都需要三个 CAD 坐标和两个照片像素坐标。")
    n = len(points)
    if xyz.shape != (n, 3) or uv.shape != (n, 2) or not np.isfinite(xyz).all() or not np.isfinite(uv).all():
        return failure("invalid_input", "CAD 与照片坐标必须为有限数值。")
    if np.any(uv < 0) or np.any(uv > [w-1, h-1]):
        return failure("pixel_bounds", "对应点超出原始照片的像素范围。")
    known_angle = payload.get("horizontalFovDeg")
    if known_angle is not None and (type(known_angle) not in (int, float) or not 0 < known_angle < 180):
        return failure("invalid_fov", "已知水平视场角应大于 0° 且小于 180°。")
    checks = select_checks(points, uv)
    fit = np.setdiff1d(np.arange(n), checks)
    if len(checks) < 2 or len(fit) < 6:
        return failure("split", "至少需要 6 个拟合点和 2 个独立检查点。")
    center = xyz[fit].mean(axis=0)
    scale = np.linalg.norm(xyz[fit] - center, axis=1).max()
    if scale <= 0:
        return failure("duplicate", "CAD 点位置相同，请标记不同的实体细节。")
    x = np.ascontiguousarray((xyz - center) / scale)
    # 检查点和拟合点之间也必须独立，禁止把同一点击作为独立验证重复使用。
    for i in range(1, n):
        if np.any(np.linalg.norm(x[:i] - x[i], axis=1) < 1e-6) or np.any(np.linalg.norm(uv[:i] - uv[i], axis=1) < 0.75):
            return failure("duplicate", "存在重复的 CAD 位置或照片像素，请为每个实体细节保留一组观测。")
    unknown = known_angle is None
    issue = shape_issue(x[fit], uv[fit], w, h, unknown)
    if issue:
        return issue
    tolerance = min(10.0, max(3.0, 0.0045 * math.hypot(w, h)))
    if unknown:
        bounds = (w / (2 * math.tan(math.radians(84))), w / (2 * math.tan(math.radians(0.25))))
        focals = np.geomspace(*bounds, num=32)
    else:
        bounds = None
        focals = [w / (2 * math.tan(math.radians(known_angle / 2)))]
    candidates = []
    for focal in focals:
        k = intrinsics(focal, w, h)
        ok, r, t, idx = cv2.solvePnPRansac(x[fit], uv[fit], k, None, iterationsCount=180,
            reprojectionError=tolerance * 1.4, confidence=0.995, flags=cv2.SOLVEPNP_EPNP)
        if not ok or idx is None:
            continue
        cost, errors = score_pose(x[fit], uv[fit], r, t, k, tolerance * 1.4)
        mask = fit[errors <= tolerance * 1.4]
        if len(mask) >= 6:
            candidates.append((cost, r, t, focal, mask))
    required = max(6, math.ceil(len(fit) * 0.65))
    best = None
    for _, r, t, focal, mask in sorted(candidates, key=lambda c: c[0])[:4]:
        for _ in range(3):
            _, r, t, focal = refine_focal(x[mask], uv[mask], r, t, focal, w, h, bounds)
            k = intrinsics(focal, w, h)
            cost, errors = score_pose(x[fit], uv[fit], r, t, k, tolerance)
            active = fit[errors <= tolerance]
            if len(active) < required:
                break
            if np.array_equal(active, mask):
                if best is None or cost < best[0]:
                    best = (cost, r, t, k, active)
                break
            mask = active
    if best is None:
        return failure("inconsistent", "拟合点无法支持一致的相机位姿。请核对照片中的特征位置、所选 CAD 表面和照片裁切。",
                       checkIndices=checks.tolist(), tolerancePx=tolerance)
    _, r, t, k, active = best
    issue = shape_issue(x[active], uv[active], w, h, unknown)
    if issue:
        return issue
    estimated, depth = projection(x, r, t, k)
    errors = np.linalg.norm(estimated - uv, axis=1)
    valid = (depth > 0) & np.isfinite(errors)
    rms = float(np.sqrt(np.mean(errors[active] ** 2)))
    check_rms = float(np.sqrt(np.mean(errors[checks] ** 2))) if valid[checks].all() else None
    inlier_set, check_set = set(active), set(checks)
    predicted = [list(map(float, p)) if good else None for p, good in zip(estimated, valid)]
    err = [float(value) if good else None for value, good in zip(errors, valid)]
    observations = [{"id": p.get("id", i), "role": "check" if i in check_set else "fit",
                     "projectedUv": predicted[i], "errorPx": err[i],
                     "inlier": bool(valid[i] and errors[i] <= tolerance) if i in check_set else i in inlier_set}
                    for i, p in enumerate(points)]
    metrics = {"fitCount": len(fit), "inlierCount": len(active), "checkCount": len(checks),
               "rmsPx": rms, "checkRmsPx": check_rms, "tolerancePx": tolerance}
    details = {"metrics": metrics, "points": observations, "inliers": active.tolist(), "checkIndices": checks.tolist(),
               "errorsPx": err, "projectedUv": predicted, "rmsPx": rms, "checkRmsPx": check_rms}
    if check_rms is None or check_rms > tolerance or np.max(errors[checks]) > 1.5 * tolerance:
        return failure("check_error", "独立检查点的重投影误差过大，当前相机注册未通过。请核对这些位置及镜头模型。", **details)
    interval = None
    if unknown:
        interval, identifiable = focal_interval(x[active], r, t, k, w, rms)
        if not identifiable or k[0, 0] < bounds[0] * 1.005 or k[0, 0] > bounds[1] / 1.005:
            return failure("focal_unresolved", "焦距与相机距离无法可靠区分。请补充不同深度且分散的对应点，或输入已知水平视场角。",
                           fovIntervalDegrees=interval, **details)
    rot = cv2.Rodrigues(r)[0]
    translation = t.ravel() * scale - rot @ center
    position = -rot.T @ translation
    world_to_cv = np.eye(4)
    world_to_cv[:3, :3], world_to_cv[:3, 3] = rot, translation
    # Three.js 镜头沿局部 -Z 向前，OpenCV 镜头沿 +Z 向前且 +Y 向下。
    camera_to_world = np.eye(4)
    camera_to_world[:3, :3] = rot.T @ np.diag([1, -1, -1])
    camera_to_world[:3, 3] = position
    angle = horizontal_angle(k[0, 0], w)
    return {"ok": True, "position": position.tolist(), "target": (position + rot[2]*np.median(depth[active])*scale).tolist(),
            "up": (-rot[1]).tolist(), "K": k.tolist(), "R": rot.tolist(), "t": translation.tolist(),
            "worldToCamera": world_to_cv.tolist(), "cameraToWorld": camera_to_world.tolist(),
            "fovDegrees": angle, "horizontalFovDeg": angle, "verticalFovDeg": horizontal_angle(k[1, 1], h),
            "lensModel": "pinhole, centered principal point, square pixels, zero distortion",
            "positionFrame": "GLB world coordinates, meters",
            "fovSource": "estimated" if unknown else "supplied", "fovIntervalDegrees": interval, **details}


def register_view(payload):
    return register_camera({"width": payload.get("width"), "height": payload.get("height"),
                            "points": payload.get("observations"), "horizontalFovDeg": payload.get("fovDegrees")})
