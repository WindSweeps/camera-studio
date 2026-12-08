import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import zipfile

from PIL import Image


def sha256_file(path):
    checksum = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            checksum.update(block)
    return checksum.hexdigest()


def read_photo(source, info, camera_id):
    if info["id"] != camera_id:
        raise ValueError(f"照片元数据应按 a、b 排列，当前预期为 {camera_id}")
    with Image.open(source, formats=("JPEG",)) as photo:
        width, height = photo.size
        photo.verify()
    for key, actual in (("width", width), ("height", height)):
        if key in info and info[key] != actual:
            raise ValueError(f"照片 {camera_id} 的 {key} 与原图不一致")
    spot = info["spot"]
    if len(spot) != 2 or not (0 <= spot[0] < width and 0 <= spot[1] < height):
        raise ValueError(f"照片 {camera_id} 的亮斑坐标超出画幅")
    position = info["position"]
    if position is not None and (len(position) != 3 or not all(math.isfinite(x) for x in position)):
        raise ValueError(f"照片 {camera_id} 的光心位置无效")
    if info["distanceMeters"] is not None and not (0 < info["distanceMeters"] < math.inf):
        raise ValueError(f"照片 {camera_id} 的距离无效")
    if info["fovDegrees"] is not None and not (0 < info["fovDegrees"] < 180):
        raise ValueError(f"照片 {camera_id} 的视场角无效")
    return dict(info, file=f"photos/{camera_id}.jpeg", width=width, height=height,
                sha256=sha256_file(source))


def build(args):
    metadata = json.loads(args.case_metadata.read_text(encoding="utf-8"))
    if not metadata["name"] or len(metadata["photos"]) != 2:
        raise ValueError("请提供案例名称和两张照片的元数据")
    reference = metadata["reference"]
    if not reference["coordinates"] or not isinstance(reference["cadOriginKnown"], bool) or len(reference["origin"]) != 3:
        raise ValueError("请在元数据中说明参考坐标与 CAD 原点的关系")
    cad = json.loads(args.metadata.read_text(encoding="utf-8"))
    for field, path in (("sourceSha256", args.step), ("modelSha256", args.mesh)):
        if field in cad and sha256_file(path) != cad[field]:
            raise ValueError(f"CAD 元数据内的 {field} 与所选文件不一致")
    sources = [args.photo_a, args.photo_b]
    photos = [read_photo(source, item, name) for source, item, name in zip(sources, metadata["photos"], ("a", "b"))]
    case = dict(metadata, photos=photos, model="iontrap.glb", metadata="cad-metadata.json",
                source="source/iontrap.STEP")
    output = args.output.resolve()
    output.mkdir(exist_ok=True, parents=True)
    with TemporaryDirectory(dir=output) as temporary:
        stage = Path(temporary)
        (stage / "case.json").write_text(json.dumps(case, ensure_ascii=False, indent=2, allow_nan=False)+"\n",
                                         encoding="utf-8")
        assets = {"iontrap.glb": args.mesh, "cad-metadata.json": args.metadata, "source/iontrap.STEP": args.step,
                  photos[0]["file"]: args.photo_a, photos[1]["file"]: args.photo_b}
        for key, path in assets.items():
            dest = stage / key
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, dest)
        names = ["case.json", *assets]
        archive_name = "iontrap.case.zip"
        with zipfile.ZipFile(stage / archive_name, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
            for key in names:
                archive.write(stage / key, key, compress_type=zipfile.ZIP_STORED if key.endswith(".jpeg") else None)
        with zipfile.ZipFile(stage / archive_name) as archive:
            if archive.namelist() != names or archive.testzip() is not None:
                raise ValueError("案例压缩包回读校验失败")
        for key in [*names, archive_name]:
            dest = output / key
            dest.parent.mkdir(parents=True, exist_ok=True)
            os.replace(stage / key, dest)
    print(output / archive_name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="将本机的 CAD、两张原始 JPEG 和显式提供的摆位资料组装成可移植案例")
    for flag in ("step", "mesh", "metadata", "case-metadata", "photo-a", "photo-b", "output"):
        parser.add_argument("--"+flag, required=True, type=Path)
    build(parser.parse_args())
