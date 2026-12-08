export const photoTypes = ".jpg,.jpeg,.png,.webp,.tif,.tiff,.bmp";

export function initializeBackend() {}

export function imageUrl(camera) {
  return "/images/" + camera.image + ".png";
}

export function exportUrl(id) {
  return "/api/export/" + id;
}

export async function api(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || "服务请求失败，请检查本地工作台。"), {diagnostics: data.diagnostics});
  return data;
}
