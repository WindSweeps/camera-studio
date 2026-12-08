import argparse
import hashlib
import io
import json
import mimetypes
import os
import re
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from PIL import Image, ImageOps, UnidentifiedImageError
from reconstruction import ReconstructionError

from scene_data import MAX_PIXELS, MAX_UPLOAD, encode, sample_project, write_scene_archive
from scene_data import checked_project as validate_project


ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
STORE = ROOT / ".studio"
PHOTOS = STORE / "photos"
RESULTS = STORE / "results"
SAMPLE = ROOT / "sample"
WORKER = threading.Lock()


def photo_path(image_id):
    if image_id in ("sample-left", "sample-right"):
        return SAMPLE / (image_id[7:] + ".png")
    if not isinstance(image_id, str) or not re.fullmatch(r"[0-9a-f]{64}", image_id):
        raise ValueError("照片编号无效，请重新导入照片。")
    path = PHOTOS / (image_id + ".png")
    if not path.is_file():
        raise ValueError("未找到照片，请重新导入照片。")
    return path


def store_photo(data):
    with Image.open(io.BytesIO(data), formats=("JPEG", "PNG", "WEBP", "TIFF", "BMP")) as source:
        if source.width * source.height > MAX_PIXELS:
            raise ValueError("照片尺寸超过 6400 万像素。")
        if getattr(source, "n_frames", 1) != 1:
            raise ValueError("请选择单帧照片。")
        image = ImageOps.exif_transpose(source).convert("RGB")
    if min(image.size) < 32:
        raise ValueError("照片的宽度和高度至少需要 32 像素。")
    normalized = io.BytesIO()
    image.save(normalized, format="PNG")
    content = normalized.getvalue()
    key = hashlib.sha256(content).hexdigest()
    path = PHOTOS / (key + ".png")
    if not path.exists():
        atomic_write(path, content)
    return {"image": key, "width": image.width, "height": image.height}


def atomic_write(path, data):
    transient = path.with_suffix("." + uuid.uuid4().hex + ".part")
    try:
        transient.write_bytes(data)
        os.replace(transient, path)
    finally:
        transient.unlink(missing_ok=True)


def checked_project(project):
    return validate_project(project, photo_path)


def build_result(project, key):
    dest = RESULTS / (key + ".zip")
    temp = dest.with_suffix("." + uuid.uuid4().hex + ".part")
    try:
        payload = write_scene_archive(project, key, photo_path, SAMPLE / "README.md", temp)
        os.replace(temp, dest)
    finally:
        temp.unlink(missing_ok=True)
    atomic_write(RESULTS / (key + ".json"), encode(payload))


class StudioHandler(BaseHTTPRequestHandler):
    def content(self, data, content_type, status=200, download=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-cache")
        if download:
            self.send_header("Content-Disposition", 'attachment; filename="' + download + '"')
        self.end_headers()
        self.wfile.write(data)

    def respond_file(self, path, download=None):
        if not path.is_file():
            self.content(encode({"error": "文件不存在。"}), "application/json", 404)
            return
        kind = mimetypes.guess_type(path)[0] or "application/octet-stream"
        self.content(path.read_bytes(), kind, download=download)

    def local_request(self):
        local = {"127.0.0.1:" + str(self.server.server_port), "localhost:" + str(self.server.server_port)}
        return self.headers.get("Host") in local

    def do_GET(self):
        if not self.local_request():
            self.content(b"", "text/plain", 403)
            return
        route = urlsplit(self.path).path
        if route == "/api/sample":
            self.content(encode(sample_project()), "application/json")
            return
        match = re.fullmatch(r"/api/(result|export)/([0-9a-f]{64})", route)
        if match:
            kind, key = match.groups()
            suffix = ".zip" if kind == "export" else ".json"
            self.respond_file(RESULTS / (key + suffix), "camera-scene.zip" if kind == "export" else None)
            return
        match = re.fullmatch(r"/images/(sample-left|sample-right|[0-9a-f]{64})\.png", route)
        if match:
            try:
                self.respond_file(photo_path(match.group(1)))
            except ValueError as error:
                self.content(encode({"error": str(error)}), "application/json", 404)
            return
        path = (STATIC / (route.lstrip("/") or "index.html")).resolve()
        if STATIC not in path.parents:
            self.content(b"", "text/plain", 404)
            return
        self.respond_file(path)

    def do_POST(self):
        origin = self.headers.get("Origin")
        if not self.local_request() or (origin and origin != "http://" + self.headers.get("Host", "")):
            self.content(b"", "text/plain", 403)
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
            limit = MAX_UPLOAD if self.path == "/api/photo" else 256_000
            if not 0 < length <= limit:
                raise ValueError("文件大小超过限制，单张照片最大 40 MB。")
            data = self.rfile.read(length)
            if self.path == "/api/photo":
                self.content(encode(store_photo(data)), "application/json")
            elif self.path == "/api/reconstruct":
                project = checked_project(json.loads(data))
                key = hashlib.sha256(self.server.algorithm_version + encode(project)).hexdigest()
                with WORKER:
                    if not (RESULTS / (key + ".json")).is_file() or not (RESULTS / (key + ".zip")).is_file():
                        build_result(project, key)
                self.respond_file(RESULTS / (key + ".json"))
            else:
                self.content(b"", "text/plain", 404)
        except (UnidentifiedImageError, Image.DecompressionBombError, OSError) as error:
            if isinstance(error, (BrokenPipeError, ConnectionResetError)):
                return
            self.content(encode({"error": "文件读写失败：" + str(error)}), "application/json", 400)
        except ReconstructionError as error:
            self.content(encode({"error": str(error), "diagnostics": error.diagnostics}), "application/json", 422)
        except (ValueError, OverflowError) as error:
            self.content(encode({"error": str(error)}), "application/json", 422)


def main():
    parser = argparse.ArgumentParser(description="本地多视角重建工作台")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    PHOTOS.mkdir(parents=True, exist_ok=True)
    RESULTS.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer(("127.0.0.1", args.port), StudioHandler)
    server.algorithm_version = hashlib.sha256(b"".join(path.read_bytes() for path in sorted(ROOT.glob("*.py")))).digest()
    print(f"多视角重建工作台 http://127.0.0.1:{server.server_port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
