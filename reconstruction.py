from dataclasses import dataclass
from itertools import combinations
from pathlib import Path

import cv2
import numpy as np

from dense import dense_points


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


def match_pair(a, b, matcher):
    empty = np.empty((0, 2), dtype=int)
    if (len(a.features) < 2 or len(b.features) < 2
            or np.linalg.norm(a.center - b.center) < 1e-9):
        return empty, [], 0
    forward = ratio_matches(matcher, a.descriptors, b.descriptors)
    backward = ratio_matches(matcher, b.descriptors, a.descriptors)
    pairs = [(i, j) for i, (j, _) in forward.items() if backward.get(j, (-1,))[0] == i]
    if len(pairs) < 8:
        return empty, [], len(pairs)
    pairs = np.asarray(pairs)
    valid, _, _ = geometry(a, b, a.features[pairs[:, 0]], b.features[pairs[:, 1]])
    verified = pairs[valid]
    if len(verified) < max(8, 0.1 * len(pairs)):
        return empty, [], len(pairs)
    scores = [max(forward[i][1], backward[j][1]) for i, j in verified]
    return verified, scores, len(pairs)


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


def reconstruct(cameras):
    if len(cameras) < 2:
        raise ValueError("至少需要两台位置不同、照片有重叠内容的相机。")
    ids = [c["id"] for c in cameras]
    if len(set(ids)) != len(ids):
        raise ValueError("每台相机需要不同的标识。")
    detector = cv2.SIFT_create(nfeatures=4500)
    matcher = cv2.BFMatcher(cv2.NORM_L2)
    views = [load_view(camera, detector) for camera in cameras]
    edges, verified_pairs, diagnostics = [], [], []
    for i, j in combinations(range(len(views)), 2):
        a, b = views[i], views[j]
        pairs, scores, candidates = match_pair(a, b, matcher)
        diagnostics.append({"cameras": [a.camera_id, b.camera_id], "mutualMatches": candidates,
                            "verifiedMatches": len(pairs), "stereoPoints": 0})
        if len(pairs):
            edges.extend((score, (i, int(m)), (j, int(n))) for score, (m, n) in zip(scores, pairs))
            verified_pairs.append((i, j, pairs, diagnostics[-1]))
    sparse = [p for track in tracks_from_matches(edges) if (p := sparse_point(views, track)) is not None]
    if len(sparse) < 8:
        raise ValueError("可验证的三维特征不足。请核对相机位置、朝向、视场角与照片配对，"
                         "并选用有拍摄间距、共同纹理清晰且已校正镜头畸变的照片。")
    dense = dense_points(views, verified_pairs, geometry, resize_transform)
    points = sparse + dense
    observed = {o["cameraId"] for p in points for o in p["observations"]}
    return {
        "points": points,
        "stats": {"sparsePoints": len(sparse), "densePoints": len(dense), "pointCount": len(points),
                  "cameraCount": len(views), "usedCameras": len(observed), "verifiedPairs": len(verified_pairs),
                  "medianSparseReprojectionErrorPx": float(np.median([p["reprojectionErrorPx"] for p in sparse]))},
        "diagnostics": {"pairs": diagnostics, "unusedCameraIds": [cid for cid in ids if cid not in observed],
                        "keypointsByCamera": {v.camera_id: len(v.features) for v in views}}
    }
