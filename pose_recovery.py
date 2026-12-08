from dataclasses import dataclass

import cv2
import numpy as np


def spread(pixels, view):
    if len(pixels) < 8 or len(np.unique(np.rint(pixels * 2).astype(int), axis=0)) < 8:
        return False
    height, width = view.gray.shape
    hull = cv2.convexHull(pixels.astype(np.float32))
    return cv2.contourArea(hull) >= width * height * 0.003


def closest_rotation(matrix):
    u, _, vt = np.linalg.svd(matrix)
    u[:, -1] *= np.linalg.det(u @ vt)
    return u @ vt


def homography_check(a, b, pairs):
    n = len(pairs)
    if n < 8:
        return np.zeros(n, dtype=bool), False
    pa, pb = a.features[pairs[:, 0]], b.features[pairs[:, 1]]
    h, mask = cv2.findHomography(pa, pb, cv2.RANSAC, 1.8, maxIters=350, confidence=0.995)
    if h is None:
        return np.zeros(n, dtype=bool), False
    planar = mask.ravel().astype(bool)
    if planar.sum() < max(8, n * 0.65):
        return planar, False
    # 标定后的纯旋转单应矩阵与旋转矩阵只差一个比例因子。
    normalized = np.linalg.solve(b.intrinsics, h @ a.intrinsics)
    if np.linalg.det(normalized) < 0:
        normalized *= -1
    rotation = closest_rotation(normalized)
    predicted = cv2.perspectiveTransform(pa[:, None], b.intrinsics @ rotation @ np.linalg.inv(a.intrinsics))
    errors = np.linalg.norm(predicted[:, 0] - pb, axis=1)
    identical = np.array_equal(a.gray, b.gray)
    return planar, bool(identical or np.count_nonzero(errors < 1.8) >= 0.92 * planar.sum())


def normalized_bearings(view, pixels):
    rays = np.column_stack((pixels, np.ones(len(pixels)))) @ np.linalg.inv(view.intrinsics).T
    return rays / rays[:, 2:3]


@dataclass
class RelativePose:
    i: int
    j: int
    rotation: np.ndarray
    translation: np.ndarray
    first_rays: np.ndarray
    second_rays: np.ndarray
    weight: int


def essential_pose(views, pair):
    a, b = views[pair.i], views[pair.j]
    if (len(pair.indices) < 16 or pair.rotation_only or pair.duplicate_view
            or np.linalg.norm(a.center - b.center) < 1e-9):
        return None
    # 多个 SIFT 方向可能对应同一个像素，估计姿态时每个位置只计一次。
    pixels = a.features[pair.indices[:, 0]]
    _, distinct = np.unique(np.rint(pixels * 2).astype(int), axis=0, return_index=True)
    distinct.sort()
    matches = pair.indices[distinct]
    if len(matches) < 16:
        return None
    pa, pb = a.features[matches[:, 0]], b.features[matches[:, 1]]
    ra, rb = normalized_bearings(a, pa), normalized_bearings(b, pb)
    focal = min(a.intrinsics[0, 0], a.intrinsics[1, 1], b.intrinsics[0, 0], b.intrinsics[1, 1])
    identity = np.eye(3)
    ea, eb = np.ascontiguousarray(ra[:, :2]), np.ascontiguousarray(rb[:, :2])
    essential, inliers = cv2.findEssentialMat(ea, eb, identity, method=cv2.RANSAC,
                                               prob=0.999, threshold=1.15 / focal, maxIters=1600)
    if essential is None or essential.shape != (3, 3):
        return None
    _, rotation, translation, mask = cv2.recoverPose(essential, ea, eb, identity, mask=inliers)
    rotated = ra @ rotation.T
    cosine = np.einsum("ij,ij->i", rotated, rb) / (np.linalg.norm(rotated, axis=1) * np.linalg.norm(rb, axis=1))
    good = (mask.ravel() != 0) & (cosine < np.cos(np.deg2rad(1.5)))
    weight = int(good.sum())
    if weight < max(16, len(matches) * 0.25) or not spread(pa[good], a) or not spread(pb[good], b):
        return None
    if pair.planar[distinct][good].mean() > 0.90:
        pair.planar_ambiguous = True
        return None
    selected = np.flatnonzero(good)
    if len(selected) > 1000:
        selected = selected[np.linspace(0, len(selected) - 1, 1000, dtype=int)]
    return RelativePose(pair.i, pair.j, rotation, translation.ravel(), ra[selected], rb[selected], weight)


def align_direction(source, target):
    cross = np.cross(source, target)
    sine = np.linalg.norm(cross)
    cosine = np.clip(source @ target, -1, 1)
    if sine > 1e-9:
        return cv2.Rodrigues(cross / sine * np.arctan2(sine, cosine))[0]
    if cosine > 0:
        return np.eye(3)
    axis = np.eye(3)[np.argmin(np.abs(source))]
    axis = np.cross(axis, source)
    return cv2.Rodrigues(axis / np.linalg.norm(axis) * np.pi)[0]


def initial_orientations(views, edges, relative, root):
    world, image, weights = [], [], []
    for e in edges:
        direction = views[e.j].center - views[e.i].center
        world.append(direction / np.linalg.norm(direction))
        image.append(-relative[e.j].T @ e.translation)
        weights.append(e.weight)
    world, image = np.asarray(world), np.asarray(image)
    weights = np.asarray(weights) / np.sum(weights)
    singular = np.linalg.svd(world * np.sqrt(weights[:, None]), compute_uv=False)
    if len(singular) > 1 and singular[1] > 0.035 * singular[0]:
        basis = closest_rotation((image * weights[:, None]).T @ world)
    else:
        # 共线基线不能约束绕基线的整体旋转，沿用参考相机输入的这一自由度。
        axis = world[np.argmax(weights)]
        measured = np.sum(image * (weights * np.sign(world @ axis))[:, None], axis=0)
        measured /= np.linalg.norm(measured)
        prior = views[root].rotation
        basis = align_direction(prior @ axis, measured) @ prior
    return {idx: rel @ basis for idx, rel in relative.items()}


def epipolar_error(e, views, ra, rb):
    baseline = views[e.i].center - views[e.j].center
    baseline = baseline / np.linalg.norm(baseline)
    x, y, z = baseline
    cross = np.array([[0, -z, y], [z, 0, -x], [-y, x, 0]])
    essential = rb @ cross @ ra.T
    l1, l2 = e.second_rays @ essential, e.first_rays @ essential.T
    fa = np.diag(views[e.i].intrinsics)[:2]
    fb = np.diag(views[e.j].intrinsics)[:2]
    denom = np.sum((l1[:, :2] / fa) ** 2 + (l2[:, :2] / fb) ** 2, axis=1)
    return np.einsum("ij,ij->i", e.second_rays, l2) / np.sqrt(np.maximum(denom, 1e-20))


def refine_orientations(views, edges, rotations, anchor=None):
    # 固定全部光心，用鲁棒 Sampson 残差联合优化各相机的三个旋转分量。
    axes = [cv2.Rodrigues(axis * 1e-5)[0] for axis in np.eye(3)]
    free = [idx for idx in rotations if idx != anchor]
    block = {idx: np.arange(3) + 3 * order for order, idx in enumerate(free)}
    size = 3 * len(block)
    for _ in range(12):
        normal, force = np.zeros((size, size)), np.zeros(size)
        loss = 0.0
        for e in edges:
            ra, rb = rotations[e.i], rotations[e.j]
            residual = epipolar_error(e, views, ra, rb)
            derivatives, slots = [], []
            if e.i in block:
                derivatives.extend(epipolar_error(e, views, axis @ ra, rb) for axis in axes)
                slots.extend(block[e.i])
            if e.j in block:
                derivatives.extend(epipolar_error(e, views, ra, axis @ rb) for axis in axes)
                slots.extend(block[e.j])
            jacobian = np.column_stack(derivatives)
            jacobian = (jacobian - residual[:, None]) / 1e-5
            weight = 1 / np.hypot(1, residual)
            columns = np.asarray(slots)
            normal[np.ix_(columns, columns)] += (jacobian.T * weight) @ jacobian
            force[columns] += jacobian.T @ (weight * residual)
            loss += np.sum(np.hypot(1, residual) - 1)
        damping = np.max(np.diag(normal)) * 1e-7 + 1e-8
        step = np.linalg.solve(normal + np.eye(size) * damping, -force)
        peak = np.max(np.abs(step))
        if peak < 1e-7:
            break
        step *= min(1, 0.12 / peak)
        accepted = False
        for scale in (1, 0.5, 0.25, 0.125):
            candidate = {**rotations, **{i: cv2.Rodrigues(step[cols] * scale)[0] @ rotations[i]
                                          for i, cols in block.items()}}
            updated_loss = sum(np.sum(np.hypot(1, epipolar_error(e, views, candidate[e.i], candidate[e.j])) - 1)
                               for e in edges)
            if updated_loss <= loss:
                rotations = candidate
                accepted = True
                break
        if not accepted:
            break
    return rotations


def recover_orientations(views, pairs):
    edges = [e for p in pairs if (e := essential_pose(views, p)) is not None]
    edges.sort(key=lambda e: e.weight, reverse=True)
    remaining = {i for e in edges for i in (e.i, e.j)}
    result = {}
    while remaining:
        root = min(remaining)
        relative = {root: np.eye(3)}
        while True:
            bridge = next((e for e in edges if (e.i in relative) != (e.j in relative)), None)
            if bridge is None:
                break
            if bridge.i in relative:
                relative[bridge.j] = bridge.rotation @ relative[bridge.i]
            else:
                relative[bridge.i] = bridge.rotation.T @ relative[bridge.j]
        local = [e for e in edges if e.i in relative]
        initial = initial_orientations(views, local, relative, root)
        fitted = refine_orientations(views, local, initial)
        # 第一台相机的输入朝向若同样解释照片，则保持该世界参考方向。
        prior = views[root].rotation
        deviation = np.degrees(np.linalg.norm(cv2.Rodrigues(fitted[root] @ prior.T)[0]))
        if deviation < 4:
            rotation = fitted[root].T @ prior
            anchored = refine_orientations(views, local, {i: r @ rotation for i, r in fitted.items()}, root)
            def median_error(poses):
                return np.median(np.abs(np.concatenate([
                    epipolar_error(e, views, poses[e.i], poses[e.j]) for e in local])))
            if median_error(anchored) < median_error(fitted) + 0.035:
                fitted = anchored
        result.update(fitted)
        remaining -= relative.keys()
    return result
