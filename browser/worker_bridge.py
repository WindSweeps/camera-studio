import hashlib
import json
from pathlib import Path
import re

from PIL import Image
from reconstruction import ReconstructionError

from scene_data import MAX_PIXELS, checked_project, encode, write_scene_archive


MODULES = Path(__file__).resolve().parent


def verify_photo(path, image_id):
    if not image_id.startswith("sample-"):
        digest = hashlib.sha256()
        with path.open("rb") as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b""):
                digest.update(chunk)
        if digest.hexdigest() != image_id:
            raise ValueError("照片内容与保存的编号不符，请重新导入照片。")
    with Image.open(path, formats=("PNG",)) as image:
        if image.width * image.height > MAX_PIXELS or min(image.size) < 32:
            raise ValueError("照片宽高至少为 32 像素，总像素数最多为 6400 万。")
        if getattr(image, "n_frames", 1) != 1:
            raise ValueError("请选择单帧照片。")
        image.verify()


def reconstruct_scene(project_json, job_path):
    job = Path(job_path)
    raw = json.loads(project_json)
    verified = {}

    def photo_path(image_id):
        if not isinstance(image_id, str) or not re.fullmatch(r"(?:sample-left|sample-right|[0-9a-f]{64})", image_id):
            raise ValueError("照片编号无效，请重新导入照片。")
        if image_id not in verified:
            path = job / (image_id + ".png")
            if not path.is_file():
                raise ValueError("未找到指定相机的照片，请重新导入照片。")
            verify_photo(path, image_id)
            verified[image_id] = path
        return verified[image_id]

    project = checked_project(raw, photo_path)
    for submitted, camera in zip(raw["cameras"], project["cameras"]):
        if any(submitted.get(key, camera[key]) != camera[key] for key in ("width", "height")):
            raise ValueError(camera["name"] + "的照片尺寸已改变，请重新导入照片并核对内参。")
    algorithm = hashlib.sha256()
    for module in ("dense.py", "pose_recovery.py", "reconstruction.py", "scene_data.py", "surface.py", "worker_bridge.py"):
        algorithm.update((MODULES / module).read_bytes())
    key = hashlib.sha256(algorithm.digest() + encode(project)).hexdigest()
    try:
        result = write_scene_archive(project, key, photo_path, MODULES / "sample-source.md", job / "scene.zip")
    except ReconstructionError as error:
        result = {"error": str(error), "diagnostics": error.diagnostics}
    return encode(result).decode("utf-8")
