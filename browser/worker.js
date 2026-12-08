const appBase = new URL(".", self.location.href);
const runtimeBase = new URL("runtime/", appBase).href;
const moduleDir = "/camera-studio/modules";
const jobDir = "/camera-studio/job";
let enginePromise;
let busy = false;

async function startEngine() {
  importScripts(new URL("pyodide.js", runtimeBase).href);
  const python = await loadPyodide({indexURL: runtimeBase});
  const sourceFiles = [
    ["dense.py", "dense.py"],
    ["reconstruction.py", "reconstruction.py"],
    ["scene_data.py", "scene_data.py"],
    ["pose_recovery.py", "pose_recovery.py"],
    ["surface.py", "surface.py"],
    ["worker_bridge.py", "worker_bridge.py"],
    ["sample/README.md", "sample-source.md"],
  ];
  python.FS.mkdirTree(moduleDir);
  const files = sourceFiles.map(async ([url, filename]) => {
    const response = await fetch(new URL(url, appBase));
    if (!response.ok) throw new Error("无法读取重建组件 " + url + "（HTTP " + response.status + "）。");
    python.FS.writeFile(moduleDir + "/" + filename, new Uint8Array(await response.arrayBuffer()));
  });
  await Promise.all([python.loadPackage(["numpy", "opencv-python", "pillow"]), ...files]);
  python.runPython("import sys\nsys.path.insert(0, '/camera-studio/modules')");
  return {python, bridge: python.pyimport("worker_bridge")};
}

function reconstruct(engine, project, images) {
  const {FS} = engine.python;
  FS.mkdir(jobDir);
  try {
    for (const {id, bytes} of images) {
      if (typeof id !== "string" || !/^(sample-left|sample-right|[0-9a-f]{64})$/.test(id)) {
        throw new Error("照片编号无效，请重新导入照片。");
      }
      if (!(bytes instanceof ArrayBuffer) || !bytes.byteLength) throw new Error("照片内容为空。");
      FS.writeFile(jobDir + "/" + id + ".png", new Uint8Array(bytes), {canOwn: true});
    }
    const result = JSON.parse(engine.bridge.reconstruct_scene(JSON.stringify(project), jobDir));
    if (result.error) return {error: result.error, diagnostics: result.diagnostics};
    const zip = FS.readFile(jobDir + "/scene.zip").buffer;
    return {result, zip};
  } finally {
    for (const entry of FS.readdir(jobDir)) {
      if (entry !== "." && entry !== "..") FS.unlink(jobDir + "/" + entry);
    }
    FS.rmdir(jobDir);
  }
}

self.onmessage = async ({data}) => {
  const {id, project, images} = data;
  if (busy) {
    self.postMessage({id, ok: false, error: "当前重建尚未完成。"});
    return;
  }
  busy = true;
  try {
    if (!enginePromise) {
      self.postMessage({id, status: "正在载入浏览器重建组件…"});
      enginePromise = startEngine().catch(error => {
        enginePromise = undefined;
        throw error;
      });
    }
    const engine = await enginePromise;
    self.postMessage({id, status: "正在匹配照片并重建三维点云…"});
    const output = reconstruct(engine, project, images);
    if (output.error) self.postMessage({id, ok: false, ...output});
    else self.postMessage({id, ok: true, ...output}, [output.zip]);
  } catch (error) {
    const message = String(error.message || error).trim().split("\n").at(-1).replace(/^ValueError:\s*/, "");
    self.postMessage({id, ok: false, error: message});
  } finally {
    busy = false;
  }
};
