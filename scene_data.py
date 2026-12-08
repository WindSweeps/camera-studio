import json
import math
import re
import zipfile

import numpy as np
from PIL import Image

from reconstruction import calibration, reconstruct
from surface import build_surface, write_obj


MAX_UPLOAD = 40 * 1024 * 1024
MAX_PIXELS = 64_000_000
SAMPLE_FOV = math.degrees(2 * math.atan(741 / (2 * 994.978)))
COORDINATES = {
    "unit": "meter",
    "world": "right-handed; +Y up; default view direction -Z",
    "camera": "OpenCV: +X right, +Y down, +Z forward",
    "pixels": "upright photo, origin at center of top-left pixel, u right and v down",
    "matrices": "row-major lists; multiply column vectors",
    "projection": "pixel_homogeneous = K @ worldToCamera[:3,:] @ [X,Y,Z,1]",
}


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def sample_project():
    cameras = []
    for side, name, x, cx in [("left", "左侧相机", 0, 311.193), ("right", "右侧相机", .193001, 342.279)]:
        cameras.append({
            "id": side, "name": name, "position": [x, 0, 0], "target": [x, 0, -1],
            "roll": 0, "fov": SAMPLE_FOV, "fovAxis": "horizontal",
            "intrinsic": {"fx": 994.978, "fy": 994.978, "cx": cx, "cy": 254.877},
            "image": "sample-" + side, "width": 741, "height": 500,
            "filename": side + ".png",
        })
    return {"name": "Middlebury · 摩托车", "cameras": cameras}


def finite_number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError("相机参数必须是有限数值。")
    return float(value)


def vector(value):
    if not isinstance(value, list) or len(value) != 3:
        raise ValueError("坐标需要包含 X、Y、Z 三个数值。")
    return [finite_number(component) for component in value]


def checked_project(project, photo_path):
    if not isinstance(project, dict):
        raise ValueError("场景格式无效。")
    rows = project.get("cameras")
    if not isinstance(rows, list) or not 2 <= len(rows) <= 32:
        raise ValueError("请选择 2 至 32 台具有照片的相机。")
    cameras = []
    seen = set()
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("相机格式无效。")
        key = row.get("id")
        if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", key) or key in seen:
            raise ValueError("场景包含无效或重复的相机编号。")
        seen.add(key)
        photo = photo_path(row.get("image"))
        with Image.open(photo) as image:
            width, height = image.size
        camera = {
            "id": key, "name": str(row.get("name", key))[:100], "image": row["image"],
            "filename": str(row.get("filename", key + ".png"))[:250],
            "position": vector(row.get("position")), "target": vector(row.get("target")),
            "roll": finite_number(row.get("roll")), "fov": finite_number(row.get("fov")),
            "fovAxis": row.get("fovAxis"), "width": width, "height": height,
        }
        if camera["position"] == camera["target"]:
            raise ValueError(camera["name"] + "的位置和注视点重合。")
        if camera["fovAxis"] not in ("horizontal", "vertical") or not 0 < camera["fov"] < 180:
            raise ValueError("视场角需要介于 0° 和 180° 之间，并指定水平或垂直方向。")
        if row.get("intrinsic") is not None:
            if not isinstance(row["intrinsic"], dict):
                raise ValueError("精确内参格式无效。")
            intrinsic = {k: finite_number(row["intrinsic"].get(k)) for k in ("fx", "fy", "cx", "cy")}
            if min(intrinsic["fx"], intrinsic["fy"]) <= 0:
                raise ValueError("焦距必须大于零。")
            camera["intrinsic"] = intrinsic
        cameras.append(camera)
    mode = project.get("poseMode", "auto")
    if mode not in ("auto", "fixed"):
        raise ValueError("请选择自动校正朝向或使用输入姿态。")
    return {"name": str(project.get("name", "我的场景"))[:120], "cameras": cameras, "poseMode": mode}


def exported_camera(camera):
    K, R, t = calibration(camera, camera["width"], camera["height"])
    transform = np.eye(4)
    transform[:3, :3] = R
    transform[:3, 3] = np.asarray(t).reshape(3)
    return {
        **camera, "image": "images/" + camera["id"] + ".png",
        "K": K.tolist(), "worldToCamera": transform.tolist(),
        "cameraToWorld": np.linalg.inv(transform).tolist(),
    }


def ply_bytes(xyz, rgb):
    vertices = np.empty(len(xyz), dtype=[("xyz", "<f4", (3,)), ("rgb", "u1", (3,))])
    vertices["xyz"] = xyz
    vertices["rgb"] = rgb
    header = ("ply\nformat binary_little_endian 1.0\nelement vertex " + str(len(xyz)) +
              "\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red"
              "\nproperty uchar green\nproperty uchar blue\nend_header\n")
    return header.encode("ascii") + vertices.tobytes()


def write_scene_archive(project, key, photo_path, sample_readme, destination):
    cameras = project["cameras"]
    inputs = [{**cam, "imagePath": str(photo_path(cam["image"]))} for cam in cameras]
    result = reconstruct(inputs, pose_mode=project.get("poseMode", "auto"))
    points = result["points"]
    if not points:
        raise ValueError("未能恢复可靠的空间点。请检查照片重叠区域、相机朝向、视场角和位置单位。")
    xyz = np.array([p["xyz"] for p in points], dtype=np.float64)
    rgb = np.array([p["rgb"] for p in points], dtype=np.uint8)
    stats = {"stats": result["stats"], "diagnostics": result["diagnostics"]}
    effective = {pose["id"]: pose for pose in result["effectiveCameras"]}
    projection = []
    for cam in cameras:
        pose = exported_camera({**cam, **effective[cam["id"]]})
        pose["inputPose"] = {k: cam[k] for k in ("position", "target", "roll")}
        projection.append(pose)
    surface = build_surface(points, projection, xyz)
    # 按空间网格选取代表点，使小型摘要覆盖整个实测区域。
    lower = xyz.min(axis=0)
    upper = xyz.max(axis=0)
    bins = np.clip(((xyz - lower) / np.maximum(upper - lower, 1e-12) * 5).astype(int), 0, 4)
    _, indices = np.unique(bins, axis=0, return_index=True)
    summary = {
        "name": project["name"], "geometry": "observed colored point cloud", "unit": "meter",
        "pointCount": len(points), "cameraCount": len(cameras), "triangleCount": surface["triangleCount"],
        "bounds": {"min": lower.tolist(), "max": upper.tolist()},
        "sampledPoints": [points[i] for i in indices],
        "observationCountByCamera": {
            c["id"]: sum(1 for point in points for obs in point["observations"] if obs["cameraId"] == c["id"])
            for c in cameras
        },
        "reconstruction": stats,
        "coverage": "Only camera-supported samples are stored. Gaps and occluded regions have unknown geometry.",
    }
    scene = {
        "schemaVersion": 2, "name": project["name"], "coordinates": COORDINATES, "cameras": projection,
        "poseSource": stats["diagnostics"]["poseSource"], "poseMode": project.get("poseMode", "auto"),
        "files": {"summary": "summary.json", "geometry": "scene.ply", "pointEvidence": "points.jsonl"},
        "observations": "One JSON object per point, with xyz in meters, rgb in sRGB bytes, "
                        "and observations containing cameraId and full-resolution pixel uv.",
    }
    if surface["triangleCount"]:
        scene["files"].update(surface="surface.obj", materials="surface.mtl")
        scene["surfaceDescription"] = "Local triangles interpolate nearby observed stereo samples. The texture comes from the named camera."
    with zipfile.ZipFile(destination, "w", zipfile.ZIP_DEFLATED, compresslevel=4) as archive:
        archive.writestr("scene.json", encode(scene))
        archive.writestr("summary.json", encode(summary))
        archive.writestr("scene.ply", ply_bytes(xyz, rgb))
        if surface["triangleCount"]:
            write_obj(archive, surface, xyz)
        with archive.open("points.jsonl", "w") as evidence:
            for p in points:
                evidence.write(encode(p) + b"\n")
        for cam in cameras:
            archive.write(photo_path(cam["image"]), "images/" + cam["id"] + ".png", zipfile.ZIP_STORED)
        if any(c["image"].startswith("sample-") for c in cameras):
            archive.write(sample_readme, "images/SOURCE.md")
    return {"id": key, "summary": summary, "surface": surface, "effectiveCameras": result["effectiveCameras"],
            "points": [{"xyz": p["xyz"], "rgb": p["rgb"]} for p in points]}
