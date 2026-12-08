import cv2
import numpy as np


def pixel_keys(uv, stride):
    cell = np.rint(uv * 8).astype(np.int64)
    return cell[..., 1] * stride + cell[..., 0]


def view_surface(camera, samples, xyz):
    if len(samples) < 12:
        return None
    width, height = camera["width"], camera["height"]
    original = np.asarray([index for index, _ in samples], dtype=np.int32)
    uv = np.asarray([coord for _, coord in samples], dtype=np.float32)
    stride = width * 8 + 1
    keys, keep = np.unique(pixel_keys(uv, stride), return_index=True)
    if len(keep) < 12:
        return None
    uv, original = uv[keep], original[keep]
    subdivision = cv2.Subdiv2D((0, 0, width, height))
    subdivision.insert(uv.tolist())
    raw = np.asarray(subdivision.getTriangleList(), dtype=np.float32).reshape(-1, 3, 2)
    if not len(raw):
        return None
    tri_keys = pixel_keys(raw, stride)
    faces = np.minimum(np.searchsorted(keys, tri_keys), len(keys) - 1)
    faces = faces[np.all(keys[faces] == tri_keys, axis=1)]
    if not len(faces):
        return None

    extrinsic = np.asarray(camera["worldToCamera"])
    depth = xyz[original] @ extrinsic[2, :3] + extrinsic[2, 3]
    corners = uv[faces]
    edges = np.roll(corners, -1, axis=1) - corners
    lengths = np.linalg.norm(edges, axis=2)
    # 用实际采样间距识别照片中的空洞，再用深度差限制跨前后景的连接。
    nearest = np.full(len(uv), np.inf)
    np.minimum.at(nearest, faces.ravel(), lengths.ravel())
    np.minimum.at(nearest, np.roll(faces, -1, axis=1).ravel(), lengths.ravel())
    spacing = np.median(nearest[np.isfinite(nearest)])
    cap = min(max(width, height) * .04, max(2.5, 3.1 * spacing))
    z = depth[faces]
    next_z = np.roll(z, -1, axis=1)
    focal = min(camera["K"][0][0], camera["K"][1][1])
    depth_limit = .009 + 3.5 * lengths / focal
    acceptable = (lengths <= cap) & (np.abs(next_z - z) <= depth_limit * np.minimum(z, next_z))
    twice_area = np.abs(edges[:, 0, 0] * edges[:, 1, 1] - edges[:, 0, 1] * edges[:, 1, 0])
    faces = faces[np.all(acceptable, axis=1) & (twice_area > .06 * lengths.max(axis=1) ** 2)]
    if not len(faces):
        return None
    # 图像坐标向下，调整绕序使表面的正面朝向提供纹理的相机。
    face_xyz = xyz[original[faces]]
    normals = np.cross(face_xyz[:, 1] - face_xyz[:, 0], face_xyz[:, 2] - face_xyz[:, 0])
    flip = np.sum(normals * (np.asarray(camera["position"]) - face_xyz[:, 0]), axis=1) < 0
    faces[flip] = faces[flip, ::-1]
    used, local = np.unique(faces.ravel(), return_inverse=True)
    texture_uv = (uv[used].astype(np.float64) + .5) / (width, height)
    return {"cameraId": camera["id"], "vertices": original[used].tolist(),
            "uv": texture_uv.round(7).ravel().tolist(), "indices": local.tolist()}


def build_surface(points, cameras, xyz):
    by_camera = {c["id"]: [] for c in cameras}
    for index, point in enumerate(points):
        if point["kind"] == "stereo":
            observation = point["observations"][0]
            by_camera[observation["cameraId"]].append((index, observation["uv"]))
    groups = []
    for camera in cameras:
        group = view_surface(camera, by_camera[camera["id"]], xyz)
        if group:
            groups.append(group)
    return {"triangleCount": sum(len(g["indices"]) // 3 for g in groups), "groups": groups}


def write_obj(archive, surface, xyz):
    materials, obj = [], ["mtllib surface.mtl"]
    offset = 1
    for group in surface["groups"]:
        key = group["cameraId"]
        materials.extend([f"newmtl view_{key}", "Kd 1 1 1", f"map_Kd images/{key}.png", ""])
        obj.extend([f"g view_{key}", f"usemtl view_{key}"])
        for x, y, z in xyz[group["vertices"]]:
            obj.append(f"v {x:.9g} {y:.9g} {z:.9g}")
        for u, v in np.asarray(group["uv"]).reshape(-1, 2):
            obj.append(f"vt {u:.7f} {1-v:.7f}")
        for a, b, c in np.asarray(group["indices"]).reshape(-1, 3) + offset:
            obj.append(f"f {a}/{a} {b}/{b} {c}/{c}")
        offset += len(group["vertices"])
    archive.writestr("surface.obj", "\n".join(obj) + "\n")
    archive.writestr("surface.mtl", "\n".join(materials) + "\n")
