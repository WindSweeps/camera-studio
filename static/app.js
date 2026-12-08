import { SceneViewport } from "./viewport.js";
import { MatchView } from "./match-view.js";
import { PhotoViews } from "./photo-views.js";
import { manualCameraSnapshot } from "./manual-points.js";
import { aimCameraAtReference } from "./manual-geometry.js";
import { openReferenceLayout } from "./reference-layout.js";
import { setupLayout, showPanel } from "./layout.js";
import { api, exportUrl, imageUrl, initializeBackend, photoTypes } from "./backend.js";

const $ = (selector) => document.querySelector(selector);
const storageKey = "shichang.projects.v1";
const saved = JSON.parse(localStorage.getItem(storageKey) || '{"projects":[],"active":null}');
let project, result = null, selected = null, viewport, placeMode = false, gridVisible = true;
let editingAngles = true, upload = null;
let matchView, photoViews, failure = null, viewerPage = "model", displayMode = "surface", pickMode = "orbit";
let freeView = "perspective";
const emptyPoints = [];
const referenceOrigin = [{xyz:[0, 0, 0], rgb:[255, 200, 84], referenceOrigin:true}];
let geometryCache;
const pendingRuns = new Set();
let message = "", errorMessage = false;
const rad = Math.PI / 180;
const count = (n) => n.toLocaleString("zh-CN");
const rounded = (n) => Number(n.toFixed(6));
const currentCamera = () => project.cameras.find(c => c.id === selected);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value !== null && value !== false) node.setAttribute(key, value === true ? "" : String(value));
  }
  node.append(...children.filter(child => child !== null));
  return node;
}

function button(text, action, attrs = {}) {
  return el("button", {type:"button", onclick:action, ...attrs}, text);
}

function persist() {
  localStorage.setItem(storageKey, JSON.stringify(saved));
}

function feedback(text, error = false) {
  message = text;
  errorMessage = error;
  status();
}

function status() {
  const node = $("#status");
  const uploaded = project?.cameras.filter(c => c.image).length || 0;
  node.textContent = message || (result ? count(result.summary.pointCount) + " 个空间点 · " + result.summary.reconstruction.stats.usedCameras + " 台相机参与重建" :
    uploaded + " 张照片 · " + (uploaded < 2 ? "至少需要两个不同视角" : "可以开始重建"));
  if (viewerPage === "reference" && project?.referenceLayout) {
    const placed = project.referenceLayout.placements.filter(p => p.position).length;
    node.textContent = "手工参考摆位 · " + placed + " / " + project.referenceLayout.placements.length + " 台相机已填写三维位置";
  }
  node.classList.toggle("error", errorMessage && viewerPage !== "reference");
  const running = pendingRuns.has(project?.id);
  $("#run").disabled = !project || running || !!upload || uploaded < 2 || uploaded !== project.cameras.length;
  $("#run").lastChild.textContent = running ? "重建中…" : "开始重建";
  const link = $("#export");
  link.setAttribute("aria-disabled", String(!result));
  if (result) link.href = exportUrl(result.id);
  else link.removeAttribute("href");
}

function effectiveCameras() {
  const poses = new Map(result?.effectiveCameras?.map(p => [p.id, p]));
  return project.cameras.map(c => poses.has(c.id) ? {...c, ...poses.get(c.id)} : c);
}

function currentManualPoints(cameras = effectiveCameras()) {
  const byId = new Map(cameras.map(c => [c.id, c]));
  return (project.manualPoints || []).filter(p => p.observations.every(o => byId.get(o.cameraId)?.image === o.image))
    .map(p => {
      if (!p.calculation) return p;
      const current = p.observations.map(o => manualCameraSnapshot(byId.get(o.cameraId)));
      return JSON.stringify(current) === JSON.stringify(p.calculation.cameras) ? p : {...p, calculation:null};
    });
}

function scenePoints(cameras) {
  if (geometryCache?.project === project && geometryCache.rev === project.rev
      && geometryCache.manual === project.manualPoints && geometryCache.result === result) return geometryCache.points;
  const manual = currentManualPoints(cameras).filter(p => p.calculation?.result.ok)
    .map(p => ({xyz:p.calculation.result.xyz, rgb:[255, 199, 84], manualNumber:p.number}));
  const auto = result?.points || emptyPoints;
  const points = manual.length ? [...auto, ...manual] : auto;
  geometryCache = {project, rev:project.rev, manual:project.manualPoints, result, points};
  return points;
}

function referenceRecord() {
  return project?.manualPoints?.find(p => p.id === project.referenceLayout?.recordId);
}

function referenceCameras() {
  const record = referenceRecord();
  if (!record) return [];
  return project.referenceLayout.placements.filter(p => p.position).map(p => {
    const c = project.cameras.find(c => c.id === p.cameraId);
    const uv = record.observations.find(o => o.cameraId === c.id).uv;
    const camera = {...c, position:p.position, target:c.target.map((v,i) => v - c.position[i] + p.position[i]),
      intrinsic:null, fov:p.fov, fovAxis:"horizontal", referencePoint:[0,0,0]};
    if (p.fov == null) return {...camera, target:[0,0,0], fovUnknown:true};
    const aimed = aimCameraAtReference(camera, uv);
    if (!aimed.ok) throw new Error(aimed.reason);
    return {...camera, target:aimed.target, roll:aimed.roll};
  });
}

function editReference(record) {
  openReferenceLayout({record, cameras:record.observations.map(o => project.cameras.find(c => c.id === o.cameraId)),
    previous:project.referenceLayout, onSave:layout => {
      project.referenceLayout = layout; persist(); chooseView("reference"); showPanel("viewer"); viewport?.fit();
    }});
}

function updateView(refreshMatches = true) {
  $("#reference-view-tab").hidden = !referenceRecord();
  if (viewerPage === "reference") {
    const layout = project.referenceLayout;
    $("#reference-details").replaceChildren(...layout.placements.map(p => {
      const name = project.cameras.find(c => c.id === p.cameraId).name;
      const distance = p.distanceMeters ?? (p.position ? Math.hypot(...p.position) : null);
      const details = [name,p.position ? "已填写位置" : "位置待填",distance == null ? null : "距原点约 " + rounded(distance*100) + " cm",
        p.fov == null ? "视场角未知" : "水平视场角 " + p.fov + "°",p.note].filter(Boolean);
      return el("p",{},details.join(" · "));
    }));
    viewport?.update(referenceCameras(), referenceOrigin, selected);
    viewport?.setDisplayMode("points");
    return;
  }
  const cameras = effectiveCameras();
  photoViews?.update(cameras, selected);
  viewport?.update(cameras, scenePoints(cameras), selected, result?.surface);
  refreshTools();
  if (refreshMatches && viewerPage === "matches") updateMatches();
}

function updateMatches() {
  matchView.update(effectiveCameras(), failure?.diagnostics || result?.summary.reconstruction.diagnostics || null, selected);
}

function chooseView(page) {
  viewerPage = page;
  const matches = page === "matches", reference = page === "reference";
  $("#model-stage").hidden = matches;
  $("#model-tools").hidden = page !== "model";
  $("#photo-tools").hidden = page !== "model" || !viewport;
  $("#reference-tools").hidden = !reference;
  $("#fit-cloud").hidden = $("#place").hidden = $(".map-key").hidden = reference;
  $("#match-stage").hidden = !matches;
  $("#model-view-tab").setAttribute("aria-pressed", String(page === "model"));
  $("#reference-view-tab").setAttribute("aria-pressed", String(reference));
  $("#match-view-tab").setAttribute("aria-pressed", String(matches));
  $("#viewer .nav-help").hidden = matches;
  if (matches || reference) { setPlace(false); viewport?.setPhotoView(null); }
  if (reference) { pickMode = "orbit"; viewport?.setPickMode("orbit"); }
  if (matches) updateMatches();
  else updateView(false);
  status();
}

function refreshTools() {
  const hasSurface = !!result?.surface?.triangleCount;
  const hasPoints = !!geometryCache?.points.length;
  const show = hasSurface && displayMode === "surface" ? "surface" : "points";
  viewport?.setDisplayMode(show);
  for (const b of document.querySelectorAll("[data-display]")) {
    b.disabled = !viewport || (b.dataset.display === "surface" ? !hasSurface : !hasPoints);
    b.setAttribute("aria-pressed", String(hasPoints && show === b.dataset.display));
  }
  for (const b of document.querySelectorAll("[data-pick]")) {
    b.disabled = !viewport || (!hasPoints && b.dataset.pick !== "orbit");
    b.setAttribute("aria-pressed", String((hasPoints ? pickMode : "orbit") === b.dataset.pick));
  }
  $("#fit-cloud").disabled = !viewport || !hasPoints;
  $("#point-style").hidden = !hasPoints || show !== "points";
  if (!hasPoints && pickMode !== "orbit") {
    pickMode = "orbit";
    viewport?.setPickMode(pickMode);
  }
}

function selectionChanged({mode, points, distanceMeters}) {
  const measure = mode === "measure";
  $("#point-readout").hidden = mode === "orbit" || placeMode;
  $("#clear-selection").hidden = !points.length;
  const lines = points.map((p, i) => (measure ? ["A","B"][i] : "坐标") + "　" +
    p.xyz.map((v,j) => ["X","Y","Z"][j] + " " + rounded(v)).join("　") + " m");
  if (distanceMeters != null) lines.push("两点距离　" + rounded(distanceMeters) + " m");
  else if (mode !== "orbit") lines.push(measure ? (points.length ? "选择终点 B" : "选择起点 A") : (points.length ? "空间点 " + (points[0].index + 1) : "单击模型上的空间点读取坐标"));
  $("#point-info").textContent = lines.join("\n");
}

function invalidate(refreshEditor = false) {
  project.rev++;
  project.resultId = null;
  result = null;
  failure = null;
  message = "";
  errorMessage = false;
  persist();
  renderList();
  if (refreshEditor) renderEditor();
  updateView();
  renderResults();
  status();
}

function selectCamera(id, reveal = false) {
  selected = id;
  renderList();
  renderEditor();
  updateView();
  pane(false);
  if (reveal) showPanel("inspector");
}

function renderList() {
  $("#count").textContent = project.cameras.length;
  $("#empty-list").hidden = project.cameras.length > 0;
  $("#camera-list").replaceChildren(...project.cameras.map((camera, i) =>
    el("button", {class:"camera-row", onclick:() => selectCamera(camera.id),
      "aria-label":"选择" + camera.name, "aria-pressed":String(camera.id === selected)},
    camera.image ? el("img", {src:imageUrl(camera), alt:"", class:"thumb"}) : el("span", {class:"no-thumb"}, "＋"),
    el("span", {class:"camera-copy"}, el("strong", {}, camera.name),
      el("small", {}, camera.image ? camera.width + " × " + camera.height : "等待导入照片")),
    el("span", {class:"seq", "aria-hidden":"true"}, String(i + 1).padStart(2, "0")))
  ));
}

function number(value, label, change, attrs = {}) {
  const box = el("input", {type:"number", step:"any", value:rounded(value), required:true, "aria-label":label, ...attrs});
  box.addEventListener("change", () => {
    const parsed = box.valueAsNumber;
    if (!Number.isFinite(parsed) || !box.checkValidity()) {
      feedback(label + "超出有效范围，已保留原值。", true);
      box.value = rounded(value);
      return;
    }
    value = parsed;
    change(parsed);
  });
  return box;
}

function field(label, input) {
  return el("label", {class:"field"}, label, input);
}

function heading(label, children) {
  return el("div", {class:"control-group"}, el("div", {class:"control-heading"}, label), children);
}

function axes(camera, key, label) {
  return el("div", {class:"triple"}, ...["X","Y","Z"].map((axis, index) =>
    el("label", {class:"xyz-field"}, axis, number(camera[key][index], label + " " + axis, value => {
      if (editingAngles && key === "position") camera.target[index] += value - camera.position[index];
      camera[key][index] = value;
      invalidate();
    }))
  ));
}

function angles(camera) {
  const [x,y,z] = camera.target.map((v,i) => v - camera.position[i]);
  return [Math.atan2(x,-z) / rad, Math.atan2(y,Math.hypot(x,z)) / rad];
}

function angleFields(camera) {
  const current = angles(camera);
  const values = ["偏航角（°）","俯仰角（°）"].map((label, index) =>
    field(label, number(current[index], label, value => {
      current[index] = value;
      const [yaw, pitch] = current.map(v => v * rad);
      const distance = Math.hypot(...camera.target.map((v,i) => v - camera.position[i])) || 1;
      const direction = [Math.sin(yaw)*Math.cos(pitch),Math.sin(pitch),-Math.cos(yaw)*Math.cos(pitch)];
      camera.target = direction.map((d,i) => camera.position[i] + d * distance);
      invalidate();
    }, index === 1 ? {min:-90,max:90} : {}))
  );
  return el("div", {class:"double"}, ...values);
}

function nominalK(camera) {
  const extent = camera.fovAxis === "horizontal" ? camera.width : camera.height;
  const f = extent / (2 * Math.tan(camera.fov * rad / 2));
  return {fx:f, fy:f, cx:(camera.width-1)/2, cy:(camera.height-1)/2};
}

function intrinsicFov(camera) {
  const horizontal = camera.fovAxis === "horizontal";
  return 2*Math.atan((horizontal ? camera.width : camera.height) /
    (2*(horizontal ? camera.intrinsic.fx : camera.intrinsic.fy))) / rad;
}

function renderEditor(expand = false) {
  const c = currentCamera();
  const root = $("#editor");
  root.replaceChildren();
  if (!c) return;
  const name = el("input", {value:c.name, maxlength:100, "aria-label":"相机名称"});
  name.onchange = () => { c.name = name.value.trim() || c.name; name.value = c.name; invalidate(); };
  const file = el("input", {type:"file",accept:photoTypes,hidden:true,"aria-label":"导入相机照片"});
  file.onchange = () => { if (file.files.length) uploadPhoto(c, file.files[0]); };
  const zone = el("div", {class:"upload-zone"}, el("div", {class:"photo-line"},
    button(c.image ? "更换照片" : "导入照片", () => file.click()),
    c.image ? button("查看照片", () => {
      $("#photo-title").textContent = c.name; $("#full-photo").src = imageUrl(c); $("#photo-dialog").showModal();
    }) : null), el("span", {class:"meta"}, c.filename || "可将照片拖入此处"), file);
  zone.ondragover = event => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); zone.classList.add("over"); } };
  zone.ondragleave = () => zone.classList.remove("over");
  zone.ondrop = event => {
    event.preventDefault(); zone.classList.remove("over");
    if (event.dataTransfer.files.length === 1) uploadPhoto(c, event.dataTransfer.files[0]);
    else feedback("每台相机对应一张照片，请逐台导入。", true);
  };
  const type = el("select", {"aria-label":"视场方向"}, el("option", {value:"horizontal"}, "水平"), el("option", {value:"vertical"}, "垂直"));
  type.value = c.fovAxis;
  type.onchange = () => {
    const old = c.intrinsic || nominalK(c);
    c.fovAxis = type.value;
    const horizontal = type.value === "horizontal";
    c.fov = 2 * Math.atan((horizontal ? c.width : c.height) / (2 * (horizontal ? old.fx : old.fy))) / rad;
    invalidate(true);
  };
  const roll = number(c.roll, "滚转角", value => {c.roll = value; invalidate();});
  const fov = number(c.fov,"视场角",value => { c.fov=value; invalidate(); }, {min:.001,max:179.999,disabled:!!c.intrinsic});
  const exact = el("input", {type:"checkbox",checked:!!c.intrinsic,disabled:!c.image});
  const detail = el("details", {open:expand},
    el("summary", {}, "镜头标定与坐标说明"),
    el("p", {class:"field-help"}, "世界坐标以米计，Y 轴向上。偏航 0° 朝向 −Z，正值转向 +X。正俯仰向上，正滚转使相机右侧向下。"),
    el("label", {class:"check"},exact, "使用照片的精确内参"),
    el("p", {class:"field-help"}, "内参以当前照片像素为单位。使用广角镜头时请导入已校正畸变的照片。"));
  exact.onchange = () => {
    if (exact.checked) c.intrinsic = nominalK(c);
    else delete c.intrinsic;
    invalidate(); renderEditor(true);
  };
  if (c.intrinsic) detail.append(el("div", {class:"double"}, ...["fx","fy","cx","cy"].map(key =>
    field(key, number(c.intrinsic[key],key, value => {
      c.intrinsic[key] = value; c.fov = intrinsicFov(c); fov.value = rounded(c.fov); invalidate();
    }, key.startsWith("f") ? {min:.000001} : {})))));
  const orientation = el("div", {class:"control-group"}, el("div", {class:"grip-line"},
    el("span", {class:"control-heading"}, editingAngles ? "相机朝向" : "注视点（米）"),
    button(editingAngles ? "输入注视点" : "输入角度", () => { editingAngles = !editingAngles; renderEditor(detail.open); }, {class:"mode-switch"})),
    editingAngles ? angleFields(c) : axes(c, "target","注视点"));
  root.append(el("div", {class:"editor-body"}, field("相机名称",name), zone, heading("位置（米）", axes(c,"position","位置")),
    orientation, field("滚转角（°）",roll), el("div", {class:"double"},field("视场角 FOV（°）",fov),field("视场方向",type)),
    detail, button("移除此相机", () => {
      if (!confirm("从当前场景移除“" + c.name + "”？")) return;
      project.cameras = project.cameras.filter(cam => cam.id !== c.id);
      discardCameraMarks(project, c.id);
      selected = project.cameras[0]?.id || null;
      invalidate(true);
    }, {class:"danger"})));
}

function discardCameraMarks(owner, cameraId) {
  if (owner.manualPoints) owner.manualPoints = owner.manualPoints.filter(p => !p.observations.some(o => o.cameraId === cameraId));
  if (owner.referenceLayout && !owner.manualPoints?.some(p => p.id === owner.referenceLayout.recordId)) {
    delete owner.referenceLayout;
    if (owner === project && viewerPage === "reference") chooseView("model");
  }
}

async function uploadPhoto(camera, file) {
  if (upload) { feedback("请等待当前照片导入完成。"); return; }
  const owner = project;
  upload = camera.id;
  feedback("正在导入 " + file.name + "…");
  try {
    if (file.size > 40 * 1024 * 1024) throw new Error("单张照片最大 40 MB。");
    const data = await api("/api/photo", {method:"POST",body:file});
    if (!owner.cameras.includes(camera)) return;
    if (camera.image !== data.image) discardCameraMarks(owner, camera.id);
    if (camera.intrinsic && (camera.width !== data.width || camera.height !== data.height)) delete camera.intrinsic;
    Object.assign(camera,data,{filename:file.name});
    if (project === owner) invalidate(true);
    else { owner.rev++; owner.resultId = null; persist(); }
  } catch (error) { if (project === owner) feedback(error.message,true); }
  finally { upload = null; status(); }
}

function addCamera(coordinates = null) {
  if (project.cameras.length >= 32) { feedback("每个场景最多可放置 32 台相机。",true); return; }
  const i = project.cameras.length;
  const pos = coordinates || [rounded(2*Math.sin(i*Math.PI/5)),1,rounded(2*Math.cos(i*Math.PI/5))];
  const target = Math.hypot(...pos) < .000001 ? [0,0,-1] : [0,0,0];
  const c = {id:crypto.randomUUID(),name:"相机 " + (i+1),position:pos,target,roll:0,fov:60,
    fovAxis:"horizontal",width:4,height:3,image:null,filename:""};
  project.cameras.push(c); selected=c.id; setPlace(false); invalidate(true); pane(false); showPanel("inspector");
  if (i === 0) viewport?.fit();
}

function pane(results) {
  $("#result-tab").setAttribute("aria-pressed",String(results));
  $("#camera-tab").setAttribute("aria-pressed",String(!results));
  $("#result-pane").hidden = !results; $("#camera-pane").hidden = results;
}

function renderAutomaticResults() {
  const panel = $("#result-pane");
  if (failure) {
    const diagnostics = failure.diagnostics;
    const actions = [button("查看照片匹配", () => { chooseView("matches"); showPanel("viewer"); })];
    if (diagnostics && project.poseMode === "fixed" && diagnostics.reasonCode === "pose_inconsistent") {
      actions.push(button("自动校正朝向并重建", () => {
        project.poseMode = "auto"; $("#pose-mode").value = "auto"; invalidate(); reconstruct(true);
      }));
    }
    panel.replaceChildren(el("div",{class:"result-body"},el("h3",{},"本次重建未完成"),
      el("p",{class:"error-text"},diagnostics?.advice || failure.message),
      el("div",{class:"result-links"}, ...actions)));
    return;
  }
  if (!result) {
    panel.replaceChildren(el("div",{class:"result-body"},el("h3",{},"尚无重建结果"),
      el("p",{class:"muted"},"为至少两台位置不同的相机导入有重叠区域的照片，然后选择“开始重建”。")));
    return;
  }
  const s = result.summary, stats = s.reconstruction.stats;
  const metric = (name, value) => el("div",{class:"metric"},name,el("b",{},value));
  const unused = s.reconstruction.diagnostics.unusedCameraIds;
  const names = id => project.cameras.find(c => c.id === id)?.name || id;
  panel.replaceChildren(el("div",{class:"result-body"},el("h3",{},s.triangleCount ? "照片纹理模型" : "彩色点云"),
    s.triangleCount ? metric("表面三角形",count(s.triangleCount)) : null,
    metric("空间点",count(s.pointCount)),metric("稠密立体匹配",count(stats.densePoints)),
    metric("特征三角测量",count(stats.sparsePoints)),
    metric("参与重建的相机",stats.usedCameras + " / " + s.cameraCount),
    metric("重建使用的朝向",s.reconstruction.diagnostics.poseSource === "recovered" ? "照片校正" : "输入姿态"),
    metric("稀疏点重投影误差中位数",stats.medianSparseReprojectionErrorPx.toFixed(2) + " px"),
    unused.length ? el("p",{class:"error-text"},"缺少有效匹配的相机：" + unused.map(names).join("、")) : null,
    button("核对照片上的匹配点", () => { chooseView("matches"); showPanel("viewer"); }),
    el("div",{},el("h3",{},"坐标范围（米）"),...["X","Y","Z"].map((axis,i) =>
      el("p",{class:"metric-axis"},axis + "　" + rounded(s.bounds.min[i]) + " 至 " + rounded(s.bounds.max[i])))),
    el("h3",{},"用于大模型"),el("p",{},"导出场景包后，先读取 summary.json 和 scene.json。按相机编号查阅照片，再用 points.jsonl 追溯每个空间点的来源像素。"),
    el("a",{class:"button",href:exportUrl(result.id),download:"camera-scene.zip"},"下载照片、点云与场景数据")));
}

function downloadManualPoints() {
  const cameras = effectiveCameras();
  const data = {name:project.name, schemaVersion:1, unit:"meter", pixels:"top-left pixel center (0,0), u right, v down",
    world:"right-handed, +Y up, default view direction -Z",
    cameras:cameras.map(({id,image,name,filename,width,height}) => ({id,image,name,filename,width,height})),
    manualPoints:currentManualPoints(cameras)};
  if (referenceRecord()) data.referenceLayout = {...project.referenceLayout, origin:[0,0,0],
    axisDefinition:"X right, Y up, Z toward viewer; positions and distances in meters; horizontal FOV in degrees, null if unknown",
    estimatedViews:referenceCameras().filter(c => !c.fovUnknown).map(manualCameraSnapshot)};
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], {type:"application/json"}));
  const link = el("a", {href:url, download:"manual-points.json"});
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function renderResults() {
  renderAutomaticResults();
  const manual = currentManualPoints();
  if (!manual.length) return;
  const valid = manual.filter(p => p.calculation?.result.ok).length;
  const inspect = () => { chooseView("model"); showPanel("viewer"); viewport?.fit(); };
  $("#result-pane").append(el("section",{class:"result-body manual-summary"},el("h3",{},"手工对应点"),
    el("p",{},manual.length + " 组像素观测 · " + valid + " 个通过几何检验的空间点"),
    el("div",{class:"result-links"},valid ? button("查看手工空间点", inspect) : null,
      button("下载手工观测 JSON", downloadManualPoints))));
}

function projectMenu() {
  $("#projects").replaceChildren(...saved.projects.map(p => el("option",{value:p.id},p.name)),
    el("option",{value:"@example"},"载入实拍示例…"));
  $("#projects").value = project.id;
}

function createProject(data) {
  const item = {id:crypto.randomUUID(),rev:0,resultId:null,...data};
  saved.projects.push(item);
  return item;
}

async function activate(item, autoRun = false) {
  project = item; saved.active = item.id; persist();
  const revision = item.rev;
  result = null; failure = null; message = ""; errorMessage = false; selected = item.cameras[0]?.id || null;
  $("#pose-mode").value = item.poseMode || "auto"; chooseView("model");
  setPlace(false); projectMenu(); renderList(); renderEditor(); renderResults(); updateView(); pane(false); status();
  if (autoRun) showPanel("viewer");
  viewport?.fit();
  if (item.resultId) {
    try {
      const data = await api("/api/result/" + item.resultId);
      if (project !== item || item.rev !== revision) return;
      result = data; updateView(); viewport?.fitCloud(); renderResults(); status();
    } catch (error) {
      if (project === item && item.rev === revision) { item.resultId=null; persist(); feedback(error.message,true); }
    }
  } else if (autoRun) await reconstruct(false);
}

async function reconstruct(openResult) {
  if (!project || pendingRuns.has(project.id)) return;
  const owner = project, revision = owner.rev;
  if (owner.cameras.some(c => !c.image) || owner.cameras.length < 2) {
    feedback("每台相机需要一张照片，至少需要两个不同的拍摄位置。",true); return;
  }
  pendingRuns.add(owner.id);
  feedback("正在匹配照片并计算空间坐标…");
  try {
    const data = await api("/api/reconstruct", {method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({name:owner.name,cameras:owner.cameras,poseMode:owner.poseMode || "auto"}),
      onStatus:text => { if (project === owner && owner.rev === revision) feedback(text); }});
    if (owner.rev !== revision) return;
    owner.resultId = data.id; persist();
    if (project !== owner) return;
    result = data; failure = null; message = ""; errorMessage = false;
    chooseView("model");
    if (openResult) { pane(true); showPanel("viewer"); }
    updateView(); viewport?.fitCloud(); renderResults();
  } catch (error) {
    if (project === owner && owner.rev === revision) {
      failure = error;
      if (error.diagnostics) { chooseView("matches"); showPanel("viewer"); }
      renderResults(); pane(true);
      feedback(error.diagnostics ? "本次重建未完成 · 查看照片匹配" : error.message,true);
    }
  }
  finally { pendingRuns.delete(owner.id); status(); }
}

function setPlace(value) {
  placeMode = value; viewport?.setPlaceMode(value);
  if (value && pickMode !== "orbit") {
    pickMode = "orbit"; viewport?.setPickMode("orbit"); refreshTools();
  }
  $("#place").setAttribute("aria-pressed",String(value));
  const msg = $("#canvas-msg");
  msg.hidden = !value; msg.textContent = value ? "在网格上单击放置相机，按 Esc 取消。" : "";
}

function photoViewChanged(view) {
  photoViews?.setView(view);
  for (const button of document.querySelectorAll("[data-view]")) {
    button.setAttribute("aria-pressed", String(!view.cameraId && button.dataset.view === freeView));
  }
}

function startViewport() {
  try {
    viewport = new SceneViewport($("#viewport"), {onSelect:id => selectCamera(id,true), onPlace:pos => addCamera(pos),
      onSelection:selectionChanged, onPhotoViewChange:photoViewChanged, imageUrl});
  } catch (error) {
    const msg = el("p",{class:"viewport-error"},"三维视图需要 WebGL 2。请在浏览器启用硬件加速后重新打开。");
    $("#viewport").append(msg);
    for (const b of document.querySelectorAll(".view-controls button,#place")) b.disabled = true;
    console.error(error);
  }
}

async function start() {
  setupLayout();
  startViewport();
  photoViews = new PhotoViews({strip:$("#photo-strip"), overlay:$("#photo-overlay"), imageUrl,
    onSelect:id => { setPlace(false); viewport?.setPhotoView(id); }});
  matchView = new MatchView($("#match-stage"), {imageUrl,onEditCamera:id => selectCamera(id,true),
    getManualPoints:currentManualPoints, onUseOrigin:editReference, onManualChange:points => {
      project.manualPoints = points;
      if (!referenceRecord()) delete project.referenceLayout;
      persist(); updateView(false); renderResults();
    }});
  await initializeBackend(saved.projects);
  $("#new").onclick = () => { $("#new-dialog").showModal(); $("#project-name").select(); };
  $("#new-form").onsubmit = event => {
    event.preventDefault();
    const name = $("#project-name").value.trim();
    if (!name) return;
    $("#new-dialog").close(); activate(createProject({name,cameras:[]})); showPanel("inspector");
  };
  $("#cancel-new").onclick = () => $("#new-dialog").close();
  $("#projects").onchange = async e => {
    try {
      if (e.target.value === "@example") await activate(createProject(await api("/api/sample")),true);
      else await activate(saved.projects.find(p => p.id === e.target.value));
    } catch (error) { feedback(error.message,true); }
  };
  $("#run").onclick = () => reconstruct(true);
  $("#pose-mode").onchange = event => { project.poseMode = event.target.value; invalidate(); };
  $("#model-view-tab").onclick = () => chooseView("model");
  $("#match-view-tab").onclick = () => chooseView("matches");
  $("#reference-view-tab").onclick = () => { chooseView("reference"); viewport?.fit(); };
  $("#edit-reference").onclick = () => editReference(referenceRecord());
  $("#download-reference").onclick = downloadManualPoints;
  $("#fit-cloud").onclick = () => viewport.fitCloud();
  $("#clear-selection").onclick = () => viewport.clearSelection();
  $("#point-size").onchange = event => viewport.setPointSize(Number(event.target.value));
  for (const b of document.querySelectorAll("[data-display]")) b.onclick = () => {
    displayMode = b.dataset.display; refreshTools();
  };
  for (const b of document.querySelectorAll("[data-pick]")) b.onclick = () => {
    setPlace(false); pickMode = b.dataset.pick; viewport.setPickMode(pickMode); refreshTools();
  };
  $("#add").onclick = () => addCamera();
  $("#close-photo").onclick = () => $("#photo-dialog").close();
  $("#result-tab").onclick = () => pane(true); $("#camera-tab").onclick = () => pane(false);
  $("#fit").onclick = () => viewport.fit();
  $("#place").onclick = () => setPlace(!placeMode);
  $("#grid").onclick = () => { gridVisible=!gridVisible; viewport.toggleGrid(gridVisible); $("#grid").setAttribute("aria-pressed",String(gridVisible)); };
  for (const b of document.querySelectorAll("[data-view]")) b.onclick = () => {
    freeView = b.dataset.view;
    viewport.setView(freeView);
    document.querySelectorAll("[data-view]").forEach(node => node.setAttribute("aria-pressed",String(node === b)));
  };
  window.addEventListener("keydown", event => { if (event.key === "Escape") setPlace(false); });
  const last = saved.projects.find(p => p.id === saved.active);
  if (last) await activate(last);
  else await activate(createProject(await api("/api/sample")),true);
}

start().catch(error => feedback(error.message,true));
