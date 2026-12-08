import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
from pathlib import Path
import shutil
from urllib.parse import unquote, urlsplit

from registration import register_camera


VIEWER = Path(__file__).resolve().parent
PREVIEW = VIEWER.parent / ".scratch" / "preview" / "camera-studio"
CASE_FILES = frozenset(("case.json", "iontrap.glb", "cad-metadata.json", "photos/a.jpeg", "photos/b.jpeg",
                        "source/iontrap.STEP", "iontrap.case.zip"))


class CaseHandler(BaseHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        super().end_headers()

    def is_local(self):
        host = self.headers.get("Host", "")
        return host in (f"127.0.0.1:{self.server.server_port}", f"localhost:{self.server.server_port}")

    def asset(self):
        path = unquote(urlsplit(self.path).path)
        if path in ("/", "/iontrap", "/iontrap/"):
            path = "/iontrap/index.html"
        if path in ("/style.css", "/layout.js"):
            return VIEWER.parent / "static" / path[1:]
        prefix, _, member = path.lstrip("/").partition("/")
        if prefix == "data":
            if member not in CASE_FILES:
                return None
            root = self.server.data_dir
        elif prefix in ("runtime", "vendor"):
            root = PREVIEW / prefix
        elif prefix == "iontrap":
            if Path(member).suffix.lower() not in {".html", ".css", ".js", ".mjs", ".svg", ".png", ".ico"} and member != "registration.py":
                return None
            root = VIEWER
        else:
            return None
        target = (root / member).resolve()
        return target if root.resolve() in target.parents and target.is_file() else None

    def serve_asset(self, send_body):
        if not self.is_local() or self.headers.get("Sec-Fetch-Site") == "cross-site":
            self.send_error(403)
            return
        path = self.asset()
        if path is None:
            self.send_error(404)
            return
        with path.open("rb") as stream:
            self.send_response(200)
            kinds = {".wasm": "application/wasm", ".glb": "model/gltf-binary", ".js": "text/javascript",
                     ".mjs": "text/javascript", ".py": "text/plain; charset=utf-8"}
            self.send_header("Content-Type", kinds.get(path.suffix, mimetypes.guess_type(path)[0] or "application/octet-stream"))
            self.send_header("Content-Length", str(path.stat().st_size))
            if path.name == "iontrap.case.zip":
                self.send_header("Content-Disposition", 'attachment; filename="iontrap.case.zip"')
            self.end_headers()
            if send_body:
                shutil.copyfileobj(stream, self.wfile)

    def do_GET(self):
        self.serve_asset(True)

    def do_HEAD(self):
        self.serve_asset(False)

    def reply(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        host = self.headers.get("Host", "")
        if not self.is_local() or self.headers.get("Origin") not in (None, "http://"+host):
            self.send_error(403)
            return
        if urlsplit(self.path).path != "/iontrap/register":
            self.send_error(404)
            return
        if self.headers.get_content_type() != "application/json":
            self.send_error(415)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 2_000_000:
                raise ValueError("注册请求的长度无效。")
            request = json.loads(self.rfile.read(length))
            if not isinstance(request, dict):
                raise ValueError("注册请求必须为 JSON 对象。")
        except (ValueError, UnicodeDecodeError) as error:
            self.reply(400, {"ok": False, "code": "invalid_request", "reason": str(error)})
            return
        self.reply(200, register_camera(request))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="在本机打开 CAD 双视角案例")
    parser.add_argument("--data", required=True, type=Path)
    parser.add_argument("--port", default=18769, type=int)
    args = parser.parse_args()
    root = args.data.resolve(strict=True)
    if not root.is_dir():
        parser.error("--data 必须为案例所在目录")
    server = ThreadingHTTPServer(("127.0.0.1", args.port), CaseHandler)
    server.data_dir = root
    print(f"http://127.0.0.1:{server.server_port}/iontrap/index.html", flush=True)
    server.serve_forever()
