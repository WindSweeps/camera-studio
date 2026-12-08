import argparse
import hashlib
import json
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from scene_data import checked_project, encode, sample_project, write_scene_archive


VERSION = "0.29.4"
BASE = f"https://cdn.jsdelivr.net/pyodide/v{VERSION}/full/"
CACHE = ROOT / ".scratch" / ("pyodide-" + VERSION)
SAMPLE_ID = "middlebury-sample-v1"
CASE_VIEWER_FILES = ("index.html", "case.css", "model.js", "spot.js", "viewer.js", "register-worker.js", "registration.py")


def fetch_asset(name, digest=None, url=None):
    path = CACHE / name
    if not path.exists():
        partial = path.with_name(path.name + ".part")
        subprocess.run(["curl", "-L", "--fail", "--silent", "--show-error", "--retry", "3",
                        "--output", str(partial), url or BASE + name], check=True)
        if digest and hashlib.sha256(partial.read_bytes()).hexdigest() != digest:
            raise ValueError(f"{name} 的下载内容未通过 SHA-256 校验。")
        partial.replace(path)
    elif digest and hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"{name} 的缓存未通过 SHA-256 校验。")
    return path


def runtime_assets():
    CACHE.mkdir(parents=True, exist_ok=True)
    lock = fetch_asset("pyodide-lock.json")
    packages = json.loads(lock.read_bytes())["packages"]
    dependencies = set()

    def include(name):
        if name in dependencies:
            return
        dependencies.add(name)
        for required in packages[name]["depends"]:
            include(required)

    for name in ["opencv-python", "numpy", "pillow"]:
        include(name)
    jobs = [(name, None, None) for name in ("pyodide.js", "pyodide.asm.js", "pyodide.asm.wasm", "python_stdlib.zip")]
    jobs.extend((packages[name]["file_name"], packages[name]["sha256"], None) for name in sorted(dependencies))
    jobs.append(("LICENSE", None, f"https://raw.githubusercontent.com/pyodide/pyodide/{VERSION}/LICENSE"))
    with ThreadPoolExecutor(max_workers=5) as pool:
        downloads = [pool.submit(fetch_asset, *args) for args in jobs]
        return [lock] + [future.result() for future in downloads]


def build(destination):
    source = ROOT / "sample"
    sample = destination / "sample"
    runtime = destination / "runtime"
    assets = runtime_assets()
    runtime.mkdir(parents=True, exist_ok=True)
    for asset in assets:
        shutil.copy2(asset, runtime / asset.name)
    shutil.copytree(ROOT / "static", destination, dirs_exist_ok=True)
    case_viewer = destination / "iontrap"
    case_viewer.mkdir(exist_ok=True)
    for filename in CASE_VIEWER_FILES:
        shutil.copy2(ROOT / "case_viewer" / filename, case_viewer / filename)
    for filename in ["backend.js", "worker.js", "worker_bridge.py"]:
        shutil.copy2(ROOT / "browser" / filename, destination / filename)
    for filename in ["reconstruction.py", "dense.py", "pose_recovery.py", "scene_data.py", "surface.py"]:
        shutil.copy2(ROOT / filename, destination / filename)
    sample.mkdir(exist_ok=True)
    for filename in ["left.png", "right.png", "README.md"]:
        shutil.copy2(source / filename, sample / filename)

    def sample_path(key):
        return {"sample-left": sample / "left.png", "sample-right": sample / "right.png"}[key]

    project = checked_project(sample_project(), sample_path)
    result = write_scene_archive(project, SAMPLE_ID, sample_path, sample / "README.md", sample / "result.zip")
    (sample / "result.json").write_bytes(encode(result))
    (sample / "project.json").write_bytes(encode({**project, "resultId": SAMPLE_ID}))
    (destination / ".nojekyll").touch()
    print(f"已构建工作台，示例包含 {len(result['points'])} 个空间点。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="构建完整的 GitHub Pages 工作台")
    parser.add_argument("--output", type=Path, default=ROOT / "dist")
    build(parser.parse_args().output.resolve())
