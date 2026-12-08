import cv2
import numpy as np


def transform_pixels(uv, matrix):
    return cv2.perspectiveTransform(uv.reshape(-1, 1, 2), matrix).reshape(-1, 2)


def disparity_image(first, second, minimum, count):
    matcher = cv2.StereoSGBM_create(
        minDisparity=minimum, numDisparities=count, blockSize=5,
        P1=8 * 25, P2=32 * 25, disp12MaxDiff=1, preFilterCap=31,
        uniquenessRatio=12, speckleWindowSize=70, speckleRange=2,
        mode=cv2.STEREO_SGBM_MODE_SGBM_3WAY
    )
    disparity = matcher.compute(first, second).astype(np.float32) / 16
    disparity[disparity <= minimum - 1] = np.nan
    return disparity


def rectification(a, b, transform):
    # 两张输入照片可以有不同的分辨率和纵横比。
    shape_a = np.asarray(a.gray.shape[::-1])
    shape_b = np.asarray(b.gray.shape[::-1])
    size = np.minimum(shape_a, shape_b)
    size = np.rint(size * min(1.0, 900 / max(size))).astype(int)
    intrinsic_a = transform(size / shape_a) @ a.intrinsics
    intrinsic_b = transform(size / shape_b) @ b.intrinsics
    relative = b.rotation @ a.rotation.T
    translation = b.rotation @ (a.center - b.center)
    if min(size) < 64:
        return None
    rot_a, rot_b, proj_a, proj_b, _, _, _ = cv2.stereoRectify(
        intrinsic_a, None, intrinsic_b, None, tuple(size),
        relative, translation, flags=cv2.CALIB_ZERO_DISPARITY, alpha=0
    )
    if (not np.isfinite(proj_a).all() or not np.isfinite(proj_b).all()
            or not 0 < proj_a[0, 0] < 3 * max(intrinsic_a[0, 0], intrinsic_a[1, 1])):
        return None
    axis = int(abs(proj_b[1, 3]) > abs(proj_b[0, 3]))
    rectified, homographies = [], []
    for view, rotation, proj in ((a, rot_a, proj_a), (b, rot_b, proj_b)):
        mx, my = cv2.initUndistortRectifyMap(view.intrinsics, None, rotation, proj[:, :3],
                                             tuple(size), cv2.CV_32FC1)
        gray = cv2.remap(view.gray, mx, my, cv2.INTER_LINEAR)
        rectified.append(np.ascontiguousarray(gray.T if axis else gray))
        homographies.append(proj[:, :3] @ rotation @ np.linalg.inv(view.intrinsics))
    return rectified, homographies, axis


def reconstruct_pair(a, b, pairs, budget, geometry, transform):
    rect = rectification(a, b, transform)
    if rect is None:
        return []
    (left, right), (ha, hb), axis = rect
    height, width = left.shape
    anchors_a = transform_pixels(a.features[pairs[:, 0]], ha)
    anchors_b = transform_pixels(b.features[pairs[:, 1]], hb)
    if axis:
        anchors_a, anchors_b = anchors_a[:, ::-1], anchors_b[:, ::-1]
    inside = np.all((anchors_a >= 0) & (anchors_a < (width, height))
                    & (anchors_b >= 0) & (anchors_b < (width, height)), axis=1)
    if np.sum(inside) < 16:
        return []
    disparities = (anchors_a[inside, 0] - anchors_b[inside, 0])
    lower, upper = np.percentile(disparities, [1, 99])
    pad = max(5, 0.12 * (upper - lower))
    minimum = int(np.floor(lower - pad))
    count = max(16, int(np.ceil((upper + pad - minimum + 1) / 16)) * 16)
    max_abs_disparity = max(abs(minimum), abs(minimum + count - 1))
    if count > 256 or max_abs_disparity + 16 >= width or count + 16 >= width:
        return []
    forward = disparity_image(left, right, minimum, count)
    reverse = disparity_image(right, left, -minimum - count + 1, count)
    step = max(2, int(np.sqrt(height * width / (budget * 2))))
    y, x = np.mgrid[step // 2:height:step, step // 2:width:step]
    y, x = y.ravel(), x.ravel()
    disparity = forward[y, x]
    good = np.isfinite(disparity)
    y, x, disparity = y[good], x[good], disparity[good]
    rx = x - disparity
    right_x = np.rint(rx).astype(int)
    inside = (right_x >= 2) & (right_x < width - 2)
    y, x, rx, disparity, right_x = (v[inside] for v in (y, x, rx, disparity, right_x))
    if not len(x):
        return []
    mismatch = np.abs(disparity + reverse[y, right_x])
    # 左右一致、局部纹理和亮度检验共同限制遮挡与弱纹理误匹配。
    left_f = left.astype(np.float32)
    right_f = right.astype(np.float32)
    mean_left, mean_right = cv2.blur(left_f, (5, 5)), cv2.blur(right_f, (5, 5))
    variance = cv2.blur(left_f * left_f, (5, 5)) - mean_left * mean_left
    appearance_error = np.abs((left_f - mean_left)[y, x] - (right_f - mean_right)[y, right_x])
    good = (mismatch <= 0.8) & (variance[y, x] >= 16) & (appearance_error <= 24)
    lrect, rrect = np.column_stack((x[good], y[good])), np.column_stack((rx[good], y[good]))
    if not len(lrect):
        return []
    if axis:
        lrect, rrect = lrect[:, ::-1], rrect[:, ::-1]
    luv = transform_pixels(lrect.astype(float), np.linalg.inv(ha))
    ruv = transform_pixels(rrect.astype(float), np.linalg.inv(hb))
    valid, xyz, angles = geometry(a, b, luv, ruv)
    for view, pixels in ((a, luv), (b, ruv)):
        valid &= np.all((pixels >= 1) & (pixels < np.array(view.gray.shape[::-1]) - 1), axis=1)
    kept = np.flatnonzero(valid)
    if len(kept) > budget:
        kept = kept[np.linspace(0, len(kept) - 1, budget, dtype=int)]
    error = mismatch[good].round(3)
    original_left, original_right = a.original_pixels(luv).round(3), b.original_pixels(ruv).round(3)
    points = []
    for i in kept:
        px, py = np.rint(luv[i]).astype(int)
        points.append({
            "kind": "stereo", "xyz": xyz[i].tolist(), "rgb": a.image[py, px, ::-1].tolist(),
            "observations": [{"cameraId": a.camera_id, "uv": original_left[i].tolist()},
                             {"cameraId": b.camera_id, "uv": original_right[i].tolist()}],
            "leftRightErrorRectifiedPx": float(error[i]), "triangulationAngleDeg": round(float(angles[i]), 3)
        })
    return points


def dense_points(views, verified_pairs, geometry, transform):
    candidates = [(i, j, matches, stats) for i, j, matches, stats in verified_pairs
                  if len(matches) >= 24 and views[i].rotation[2] @ views[j].rotation[2] > np.cos(np.deg2rad(45))]
    candidates.sort(key=lambda item: len(item[2]), reverse=True)
    selected, covered, extras = [], set(), []
    for pair in candidates:
        i, j = pair[:2]
        if i not in covered or j not in covered:
            selected.append(pair)
            covered.update((i, j))
        else:
            extras.append(pair)
    limit = max(1, min(len(views), 10))
    selected = (selected + extras)[:limit]
    points = []
    for i, j, matches, stats in selected:
        result = reconstruct_pair(views[i], views[j], matches, 18000 // len(selected), geometry, transform)
        stats["stereoPoints"] = len(result)
        points.extend(result)
    return points
