from dataclasses import dataclass, replace
from hashlib import sha256
from itertools import combinations
from pathlib import Path

import cv2
import numpy as np

from dense import dense_points
from pose_recovery import homography_check, recover_orientations, spread


class ReconstructionError(ValueError):
    def __init__(self, message, diagnostics):
        super().__init__(message)
        self.diagnostics = diagnostics


def calibration(camera, width, height):
    position = np.asarray(camera["position"], dtype=np.float64)
    target = np.asarray(camera["target"], dtype=np.float64)
    if any(v.shape != (3,) or not np.isfinite(v).all() for v in (position, target)):
        raise ValueError("相机位置和朝向目标需要三个有限坐标。")
    forward = target - position
    distance = np.linalg.norm(forward)
    if distance < 1e-10:
        raise ValueError("相机位置与朝向目标重合，请移动其中一个。")
    forward /= distance
    right = np.cross(forward, [0.0, 1.0, 0.0])
    if np.linalg.norm(right) < 1e-8:
        right = np.array([1.0, 0.0, 0.0]) - forward * forward[0]
    right /= np.linalg.norm(right)
    down = np.cross(forward, right)
    roll = np.deg2rad(float(camera.get("roll", 0)))
    if not np.isfinite(roll):
        raise ValueError("相机滚转角需要有限数值。")
    rotation = np.stack((np.cos(roll) * right + np.sin(roll) * down,
                         np.cos(roll) * down - np.sin(roll) * right, forward))
    intrinsic = camera.get("intrinsic")
    if intrinsic is None:
        fov = float(camera["fov"])
        axis = camera.get("fovAxis", "horizontal")
        if axis not in ("horizontal", "vertical") or not 0 < fov < 180:
            raise ValueError("视场角需要介于 0° 与 180° 之间，并指定水平或垂直方向。")
        extent = width if axis == "horizontal" else height
        fx = fy = extent / (2 * np.tan(np.deg2rad(fov / 2)))
        cx, cy = (width - 1) / 2, (height - 1) / 2
    else:
        fx, fy, cx, cy = (float(intrinsic[key]) for key in ("fx", "fy", "cx", "cy"))
    if min(fx, fy) <= 0 or not np.isfinite([fx, fy, cx, cy]).all():
        raise ValueError("相机焦距必须为有限正数，主点必须为有限像素坐标。")
    matrix = np.array([[fx, 0, cx], [0, fy, cy], [0, 0, 1.0]], dtype=np.float64)
    return matrix, rotation, -rotation @ position


def resize_transform(scale):
    sx, sy = scale
    return np.array([[sx, 0, (sx - 1) / 2], [0, sy, (sy - 1) / 2], [0, 0, 1]])


@dataclass
class View:
    camera_id: str
    rotation: np.ndarray
    translation: np.ndarray
    center: np.ndarray
    intrinsics: np.ndarray
    projection: np.ndarray
    scale: np.ndarray
    image: np.ndarray
    gray: np.ndarray
    features: np.ndarray
    descriptors: np.ndarray

    def original_pixels(self, uv):
        return (uv + 0.5) / self.scale - 0.5


def load_view(camera, detector):
    path = Path(camera["imagePath"])
    image = cv2.imread(str(path), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION)
    if image is None:
        raise ValueError(f"无法读取相机 {camera['id']} 的照片。")
    height, width = image.shape[:2]
    if min(width, height) < 32:
        raise ValueError(f"相机 {camera['id']} 的照片过小，最短边需要至少 32 像素。")
    intrinsics, rotation, translation = calibration(camera, width, height)
    scale_factor = min(1.0, 1440 / max(width, height))
    size = np.maximum(1, np.rint(np.array([width, height]) * scale_factor).astype(int))
    if min(size) < 16:
        raise ValueError(f"相机 {camera['id']} 的照片过于狭长，无法提取二维纹理。")
    scale = size / (width, height)
    if scale_factor < 1:
        image = cv2.resize(image, tuple(size), interpolation=cv2.INTER_AREA)
    working_intrinsics = resize_transform(scale) @ intrinsics
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    keypoints, descriptors = detector.detectAndCompute(gray, None)
    uv = np.array([k.pt for k in keypoints], dtype=np.float64).reshape(-1, 2)
    return View(camera["id"], rotation, translation, np.asarray(camera["position"]),
                working_intrinsics, working_intrinsics @ np.column_stack((rotation, translation)),
                scale, image, gray, uv, descriptors)


def ratio_matches(matcher, a, b):
    nearest = matcher.knnMatch(a, b, k=2)
    return {m.queryIdx: (m.trainIdx, m.distance / max(n.distance, 1e-6))
            for m, n in nearest if m.distance < 0.77 * n.distance}


def geometry(a, b, pixels_a, pixels_b):
    homogeneous = cv2.triangulatePoints(a.projection, b.projection, pixels_a.T, pixels_b.T).T
    finite_w = np.abs(homogeneous[:, 3]) > 1e-12
    xyz = homogeneous[:, :3] / np.where(finite_w, homogeneous[:, 3], 1)[:, None]
    accepted = finite_w & np.isfinite(xyz).all(axis=1)
    for view, pixels in ((a, pixels_a), (b, pixels_b)):
        image_xyz = xyz @ view.projection[:, :3].T + view.projection[:, 3]
        depth = image_xyz[:, 2]
        accepted &= depth > 1e-10
        residual = image_xyz[:, :2] / np.where(depth > 1e-10, depth, 1)[:, None] - pixels
        accepted &= np.linalg.norm(residual, axis=1) < 2.25
    ray_a, ray_b = xyz - a.center, xyz - b.center
    length = np.linalg.norm(ray_a, axis=1) * np.linalg.norm(ray_b, axis=1)
    cosine = np.einsum("ij,ij->i", ray_a, ray_b) / np.maximum(length, 1e-18)
    angles = np.degrees(np.arccos(np.clip(np.abs(cosine), 0, 1)))
    accepted &= angles >= 1.5
    return accepted, xyz, angles


@dataclass
class Pair:
    i: int
    j: int
    indices: np.ndarray
    scores: np.ndarray
    planar: np.ndarray
    rotation_only: bool
    planar_ambiguous: bool = False
    duplicate_view: bool = False


def match_pair(views, i, j, matcher):
    a, b = views[i], views[j]
    pairs, scores = [], []
    if len(a.features) >= 2 and len(b.features) >= 2:
        forward = ratio_matches(matcher, a.descriptors, b.descriptors)
        backward = ratio_matches(matcher, b.descriptors, a.descriptors)
        for m, (n, ratio) in forward.items():
            if n in backward and backward[n][0] == m:
                pairs.append((m, n))
                scores.append(max(ratio, backward[n][1]))
    indices = np.asarray(pairs, dtype=int).reshape(-1, 2)
    planar, rotation_only = homography_check(a, b, indices)
    return Pair(i, j, indices, np.asarray(scores), planar, rotation_only)


def verified_matches(views, pair):
    a, b = views[pair.i], views[pair.j]
    n = len(pair.indices)
    empty = np.zeros(n, dtype=bool)
    if n < 8 or pair.rotation_only or pair.duplicate_view or np.linalg.norm(a.center - b.center) < 1e-9:
        return empty, np.inf
    pa, pb = a.features[pair.indices[:, 0]], b.features[pair.indices[:, 1]]
    valid, xyz, _ = geometry(a, b, pa, pb)
    if (valid.sum() < max(8, 0.1 * n) or not spread(pa[valid], a) or not spread(pb[valid], b)):
        return empty, np.inf
    errors = []
    for view, uv in ((a, pa), (b, pb)):
        h = xyz[valid] @ view.projection[:, :3].T + view.projection[:, 3]
        errors.append(np.linalg.norm(h[:, :2] / h[:, 2, None] - uv[valid], axis=1))
    return valid, float(np.median(np.maximum(*errors)))


def sample_matches(views, pair, mask, limit):
    a, b = views[pair.i], views[pair.j]
    pa, pb = a.features[pair.indices[:, 0]], b.features[pair.indices[:, 1]]
    counts = [int(mask.sum()), int((~mask).sum())]
    first = min(counts[0], max(limit // 2, limit - counts[1]))
    samples = []
    for accepted, quota in ((True, first), (False, limit - first)):
        rows = np.flatnonzero(mask == accepted)
        if not len(rows) or quota <= 0:
            continue
        coords = np.column_stack((pa[rows] / a.gray.shape[::-1], pb[rows] / b.gray.shape[::-1]))
        chosen = int(np.argmin(pair.scores[rows]))
        distance = np.full(len(rows), np.inf)
        for _ in range(min(quota, len(rows))):
            index = rows[chosen]
            samples.append({"a": a.original_pixels(pa[index]).round(2).tolist(),
                            "b": b.original_pixels(pb[index]).round(2).tolist(), "verified": accepted})
            distance = np.minimum(distance, np.sum((coords - coords[chosen]) ** 2, axis=1))
            distance[chosen] = -1
            chosen = int(np.argmax(distance))
    return samples


def pose_fit(views, pairs):
    checks = [verified_matches(views, p) for p in pairs]
    coverage, strong = set(), set()
    total, residual_sum = 0, 0
    for pair, (mask, error) in zip(pairs, checks):
        n = int(mask.sum())
        if n:
            coverage.update((pair.i, pair.j))
            total += n
            residual_sum += n * error
            if n >= len(mask) * 0.65 and error < 0.65:
                strong.update((pair.i, pair.j))
    return checks, coverage, strong, total, residual_sum / max(1, total)


def oriented_view(view, rotation):
    translation = -rotation @ view.center
    projection = view.intrinsics @ np.column_stack((rotation, translation))
    return replace(view, rotation=rotation, translation=translation, projection=projection)


def effective_camera(camera, view, changed):
    params = {key: camera[key] for key in ("id", "position", "target")}
    params["roll"] = camera.get("roll", 0)
    if changed:
        target_distance = np.linalg.norm(np.asarray(camera["target"]) - view.center)
        forward, right = view.rotation[2], view.rotation[0]
        base = np.cross(forward, [0., 1., 0.])
        if np.linalg.norm(base) < 1e-8:
            base = np.array([1., 0., 0.]) - forward * forward[0]
        base /= np.linalg.norm(base)
        params["target"] = (view.center + target_distance * forward).tolist()
        params["roll"] = float(np.degrees(np.arctan2(right @ np.cross(forward, base), right @ base)))
    return params


def tracks_from_matches(edges):
    # 同一条轨迹中的每台相机只贡献一次观测。
    parents, members = {}, {}

    def root(node):
        while parents[node] != node:
            parents[node] = parents[parents[node]]
            node = parents[node]
        return node

    for _, first, second in sorted(edges):
        for node in (first, second):
            if node not in parents:
                parents[node] = node
                members[node] = {node[0]: node[1]}
        a, b = root(first), root(second)
        if a == b or members[a].keys() & members[b].keys():
            continue
        if len(members[a]) < len(members[b]):
            a, b = b, a
        parents[b] = a
        members[a].update(members.pop(b))
    return [sorted(m.items()) for m in members.values() if len(m) >= 2]


def sparse_point(views, track):
    equations, rays, observations = [], [], []
    for view_index, keypoint_index in track:
        view = views[view_index]
        uv = view.features[keypoint_index]
        camera_ray = np.linalg.solve(view.intrinsics, [*uv, 1.0])
        extrinsic = np.column_stack((view.rotation, view.translation))
        equations.extend(camera_ray[:2, None] * extrinsic[2] - extrinsic[:2])
        ray = camera_ray @ view.rotation
        rays.append(ray / np.linalg.norm(ray))
        observations.append((view, uv))
    _, _, vt = np.linalg.svd(np.stack(equations), full_matrices=False)
    if abs(vt[-1, 3]) < 1e-12:
        return None
    xyz = vt[-1, :3] / vt[-1, 3]
    evidence, colors, errors = [], [], []
    for view, uv in observations:
        projected = view.projection[:, :3] @ xyz + view.projection[:, 3]
        if projected[2] <= 0:
            return None
        residual = projected[:2] / projected[2] - uv
        if np.linalg.norm(residual) >= 2.25:
            return None
        errors.append(np.linalg.norm(residual / view.scale))
        x, y = np.rint(uv).astype(int)
        colors.append(view.image[y, x, ::-1])
        evidence.append({"cameraId": view.camera_id, "uv": view.original_pixels(uv).round(3).tolist()})
    cosine = np.min(np.abs(np.asarray(rays) @ np.asarray(rays).T))
    angle = np.degrees(np.arccos(np.clip(cosine, 0, 1)))
    if angle < 1.5:
        return None
    return {
        "kind": "sparse", "xyz": xyz.tolist(), "rgb": np.rint(np.median(colors, axis=0)).astype(int).tolist(),
        "observations": evidence, "reprojectionErrorPx": round(float(np.sqrt(np.mean(np.square(errors)))), 4),
        "triangulationAngleDeg": round(float(angle), 3)
    }


def failure_reason(views, pairs, verified, pose_mode):
    if all(np.linalg.norm(views[p.i].center - views[p.j].center) < 1e-9 for p in pairs):
        return "coincident_centers", "相机光心重合。请填写不同拍摄位置的实际坐标，单位为米。"
    if sum(len(v.features) >= 8 for v in views) < 2:
        return "insufficient_features", "至少两张照片需要清晰的纹理。请检查对焦、曝光和物体表面细节。"
    candidates = [p for p in pairs if len(p.indices) >= 8]
    if not candidates:
        return "insufficient_matches", "照片之间缺少共同特征。请增加能够看见同一处细节的相邻视角。"
    if all(p.rotation_only or p.planar_ambiguous for p in candidates):
        return "low_parallax", "匹配集中在单一平面，或可由同一位置的转动解释。请移动相机并保留近处和远处的共同纹理。"
    if not verified:
        advice = "请核对照片与相机的配对、位置和视场角，并检查镜头畸变。"
        if pose_mode == "fixed":
            advice += "输入朝向为估计值时，可以使用自动姿态模式。"
        return "pose_inconsistent", advice
    return "insufficient_tracks", "能够在不同视角中相互印证的空间点太少，请补充拍摄角度接近且有重叠纹理的照片。"


def reconstruct(cameras, pose_mode="auto"):
    if len(cameras) < 2:
        raise ValueError("至少需要两台位置不同、照片有重叠内容的相机。")
    if pose_mode not in ("auto", "fixed"):
        raise ValueError("请选择自动姿态或固定姿态模式。")
    ids = [c["id"] for c in cameras]
    if len(set(ids)) != len(ids):
        raise ValueError("每台相机需要不同的标识。")
    detector = cv2.SIFT_create(nfeatures=4500)
    matcher = cv2.BFMatcher(cv2.NORM_L2)
    views = [load_view(camera, detector) for camera in cameras]
    pairs = [match_pair(views, i, j, matcher) for i, j in combinations(range(len(views)), 2)]
    first_image = {}
    duplicates = {}
    for idx, view in enumerate(views):
        fingerprint = (view.gray.shape, sha256(view.gray).digest())
        if fingerprint in first_image:
            duplicates[idx] = first_image[fingerprint]
        else:
            first_image[fingerprint] = idx
    for pair in pairs:
        pair.duplicate_view = pair.i in duplicates or pair.j in duplicates
    checks, covered, strong, total, median = pose_fit(views, pairs)
    changed = set()
    if pose_mode == "auto" and len(strong) < len(views) - len(duplicates):
        rotations = recover_orientations(views, pairs)
        if rotations:
            adjusted = [oriented_view(view, rotations[i]) if i in rotations else view for i, view in enumerate(views)]
            alt, alt_covered, alt_strong, alt_total, alt_median = pose_fit(adjusted, pairs)
            improved = (len(alt_covered) > len(covered) or len(alt_strong) > len(strong)
                        or alt_total > total * 1.12 or (alt_total >= total and alt_median < 0.6 * median))
            if covered.issubset(alt_covered) and improved:
                changed = {i for i, r in rotations.items() if np.linalg.norm(views[i].rotation - r) > 1e-9}
                views, checks = adjusted, alt
    diagnostics = {"pairs": [], "keypointsByCamera": {v.camera_id: len(v.features) for v in views},
                   "unusedCameraIds": ids.copy(), "poseMode": pose_mode,
                   "poseSource": "recovered" if changed else "input", "reasonCode": "ok", "advice": "",
                   "duplicateOf": {ids[i]: ids[original] for i, original in duplicates.items()}}
    edges, verified_pairs = [], []
    sample_limit = min(48, 2400 // len(pairs))
    for pair, (mask, _) in zip(pairs, checks):
        i, j = pair.i, pair.j
        verified = pair.indices[mask]
        row = {"cameras": [ids[i], ids[j]], "mutualMatches": len(pair.indices),
               "verifiedMatches": len(verified), "stereoPoints": 0,
               "samples": sample_matches(views, pair, mask, sample_limit)}
        diagnostics["pairs"].append(row)
        if len(verified):
            edges.extend((s, (i, int(m)), (j, int(n))) for s, (m, n) in zip(pair.scores[mask], verified))
            verified_pairs.append((i, j, verified, row))
    sparse = [p for track in tracks_from_matches(edges) if (p := sparse_point(views, track)) is not None]
    if len(sparse) < 8:
        reason, advice = failure_reason(views, pairs, verified_pairs, pose_mode)
        if len(duplicates) == len(views) - 1:
            reason, advice = "low_parallax", "所有相机使用了相同的照片。请从不同位置拍摄，并为相机选择各自的照片。"
        diagnostics.update(reasonCode=reason, advice=advice)
        raise ReconstructionError(advice, diagnostics)
    dense = dense_points(views, verified_pairs, geometry, resize_transform)
    points = sparse + dense
    observed = {o["cameraId"] for p in points for o in p["observations"]}
    diagnostics["unusedCameraIds"] = [cid for cid in ids if cid not in observed]
    diagnostics["adjustedCameraIds"] = [ids[i] for i in sorted(changed)]
    if diagnostics["unusedCameraIds"]:
        diagnostics.update(reasonCode="partial", advice="部分相机缺少共同观测。可查看相机对的匹配位置，并补充相邻视角。")
        if set(diagnostics["unusedCameraIds"]) == set(diagnostics["duplicateOf"]):
            diagnostics["advice"] = "重复的照片只参与一次重建。请为其余相机选择对应拍摄位置的照片。"
    multi_view = sum(len(p["observations"]) >= 3 for p in sparse)
    return {
        "points": points,
        "effectiveCameras": [effective_camera(cam, view, i in changed) for i, (cam, view) in enumerate(zip(cameras, views))],
        "stats": {"sparsePoints": len(sparse), "densePoints": len(dense), "pointCount": len(points),
                  "cameraCount": len(views), "usedCameras": len(observed), "verifiedPairs": len(verified_pairs),
                  "multiViewTracks": multi_view, "maxViewsPerTrack": max(len(p["observations"]) for p in sparse),
                  "medianSparseReprojectionErrorPx": float(np.median([p["reprojectionErrorPx"] for p in sparse]))},
        "diagnostics": diagnostics
    }
