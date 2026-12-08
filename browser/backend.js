const asset = path => new URL(path, import.meta.url).href;
const sampleId = "middlebury-sample-v1";
const samplePhotos = new Map([
  ["sample-left", asset("./sample/left.png")],
  ["sample-right", asset("./sample/right.png")],
]);
const photos = new Map();
const archives = new Map();
const allowedTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/bmp", "image/x-ms-bmp"]);
export const photoTypes = ".jpg,.jpeg,.png,.webp,.bmp";
let database, initialization, workQueue = Promise.resolve();

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("camera-studio:" + new URL(".", import.meta.url).pathname, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("photos", {keyPath: "id"});
      request.result.createObjectStore("results", {keyPath: "id"});
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("请关闭其他已打开的重建工作台，然后刷新此页面。"));
  });
}

function access(storeName, mode, operation) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, mode);
    const request = operation(transaction.objectStore(storeName));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => {
      const error = transaction.error || request.error;
      reject(error?.name === "QuotaExceededError" ? new Error("浏览器存储空间不足，无法保存此次结果。") : error);
    };
  });
}

function objectUrl(map, key, blob) {
  if (!map.has(key)) map.set(key, URL.createObjectURL(blob));
  return map.get(key);
}

export async function initializeBackend() {
  if (!initialization) initialization = (async () => {
    database = await openDatabase();
    database.onversionchange = () => database.close();
    const saved = await access("photos", "readonly", store => store.getAll());
    for (const {id, png} of saved) objectUrl(photos, id, png);
  })();
  return initialization;
}

export function imageUrl(camera) {
  return samplePhotos.get(camera.image) || photos.get(camera.image) || null;
}

export function exportUrl(id) {
  return id === sampleId ? asset("./sample/result.zip") : archives.get(id) || null;
}

async function readAsset(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error("示例资源读取失败，请刷新页面后重试。");
  return response;
}

async function uploadPhoto(file) {
  if (!(file instanceof Blob) || !file.size || file.size > 40 * 1024 * 1024) {
    throw new Error("请选择小于或等于 40 MB 的照片。");
  }
  if ((file.type && !allowedTypes.has(file.type.toLowerCase())) ||
      (!file.type && !/\.(jpe?g|png|webp|bmp)$/i.test(file.name || ""))) {
    throw new Error("请选择 JPEG、PNG、WebP 或 BMP 照片。");
  }
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, {imageOrientation: "from-image"});
  } catch {
    throw new Error("浏览器无法解码这张照片，请检查文件或将照片转换为 JPEG 或 PNG。");
  }
  const {width, height} = bitmap;
  let png;
  try {
    if (Math.min(width, height) < 32 || width * height > 64_000_000) {
      throw new Error("照片每边至少需要 32 像素，总像素数最多为 6400 万。");
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", {alpha: false, colorSpace: "srgb"});
    if (!context) throw new Error("浏览器无法创建图像解码画布。");
    context.drawImage(bitmap, 0, 0);
    png = await new Promise((resolve, reject) => canvas.toBlob(
      blob => blob ? resolve(blob) : reject(new Error("浏览器无法保存此尺寸的照片。")), "image/png"));
  } finally {
    bitmap.close();
  }
  const digest = await crypto.subtle.digest("SHA-256", await png.arrayBuffer());
  const id = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  await access("photos", "readwrite", store => store.put({id, png, original: file, width, height}));
  objectUrl(photos, id, png);
  return {image: id, width, height};
}

async function imageBytes(id) {
  if (samplePhotos.has(id)) return (await readAsset(samplePhotos.get(id))).arrayBuffer();
  const photo = await access("photos", "readonly", store => store.get(id));
  if (!photo) throw new Error("未找到场景使用的照片，请在对应相机中重新导入。");
  return photo.png.arrayBuffer();
}

async function loadResult(id) {
  if (id === sampleId) return (await readAsset(asset("./sample/result.json"))).json();
  const saved = await access("results", "readonly", store => store.get(id));
  if (!saved) throw new Error("未找到此场景的重建记录，请重新计算。");
  objectUrl(archives, id, saved.zip);
  return saved.result;
}

function runWorker(project, images, onStatus) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const worker = new Worker(asset("./worker.js"));
    worker.onmessage = ({data}) => {
      if (data.id !== id) return;
      if (typeof data.status === "string" && data.ok === undefined) {
        onStatus?.(data.status);
        return;
      }
      worker.terminate();
      if (data.ok && /^[0-9a-f]{64}$/.test(data.result?.id) && data.zip instanceof ArrayBuffer) resolve(data);
      else reject(Object.assign(new Error(data.error || "计算程序返回了无效的重建结果。"), {diagnostics: data.diagnostics}));
    };
    worker.onerror = event => {
      worker.terminate();
      reject(new Error(event.message || "浏览器加载重建程序失败。"));
    };
    worker.onmessageerror = () => {
      worker.terminate();
      reject(new Error("浏览器无法读取重建程序的响应。"));
    };
    worker.postMessage({id, project, images}, images.map(image => image.bytes));
  });
}

async function reconstruct(project, onStatus) {
  if (!Array.isArray(project.cameras) || project.cameras.length < 2 || project.cameras.length > 32) {
    throw new Error("每个场景需要 2 至 32 台相机。");
  }
  const keys = [...new Set(project.cameras.map(camera => camera.image))];
  const images = await Promise.all(keys.map(async id => ({id, bytes: await imageBytes(id)})));
  const data = await runWorker(project, images, onStatus);
  const id = data.result.id;
  const zip = new Blob([data.zip], {type: "application/zip"});
  await access("results", "readwrite", store => store.put({id, result: data.result, zip}));
  objectUrl(archives, id, zip);
  return data.result;
}

export async function api(url, options = {}) {
  await initializeBackend();
  const method = (options.method || "GET").toUpperCase();
  if (method === "GET" && url === "/api/sample") return (await readAsset(asset("./sample/project.json"))).json();
  if (method === "GET" && url.startsWith("/api/result/")) return loadResult(url.slice("/api/result/".length));
  if (method === "POST" && url === "/api/photo") return uploadPhoto(options.body);
  if (method === "POST" && url === "/api/reconstruct") {
    const project = JSON.parse(options.body);
    const run = workQueue.then(() => reconstruct(project, options.onStatus));
    workQueue = run.catch(() => {});
    return run;
  }
  throw new Error("未知的工作台操作。");
}
