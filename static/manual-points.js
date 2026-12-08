import {triangulateObservationPair} from './manual-geometry.js';

const letters = ['A', 'B'];
const measurement = new Intl.NumberFormat('zh-CN', {maximumSignificantDigits: 7, useGrouping: false});
const pixels = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 3, useGrouping: false});

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function button(label, action, className) {
  const node = element('button', className, label);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

export function manualCameraSnapshot(camera) {
  const {id, image, width, height, position, target, roll, fov, fovAxis, intrinsic} = camera;
  return {id, image, width, height, position: [...position], target: [...target],
    roll: roll ?? 0, fov, fovAxis: fovAxis ?? 'horizontal',
    intrinsic: intrinsic ? {fx: intrinsic.fx, fy: intrinsic.fy, cx: intrinsic.cx, cy: intrinsic.cy} : null};
}

function photoBounds(img, camera) {
  if (img.naturalWidth !== camera.width || img.naturalHeight !== camera.height) return null;
  const rect = img.getBoundingClientRect();
  const scale = Math.min(rect.width / camera.width, rect.height / camera.height);
  if (!(scale > 0)) return null;
  const width = camera.width * scale, height = camera.height * scale;
  return {left: rect.left + (rect.width - width) / 2, top: rect.top + (rect.height - height) / 2,
    width, height, scale};
}

function geometryText(calculation, cameras) {
  if (!calculation) return '二维像素观测';
  const {result, poseLabel} = calculation;
  const text = [poseLabel];
  if (result.ok) {
    text.push('XYZ (' + result.xyz.map(v => measurement.format(v)).join(', ') + ') m');
  } else {
    text.push(result.reason);
  }
  if (Number.isFinite(result.angleDeg)) text.push('射线夹角 ' + pixels.format(result.angleDeg) + '°');
  if (result.errorsPx) {
    const errors = cameras.map(camera => result.errorsPx[calculation.cameras.findIndex(c => c.id === camera.id)]);
    text.push('重投影误差 ' + errors.map((v, i) => letters[i] + ' ' + pixels.format(v) + ' px').join('、'));
  }
  return text.join(' · ');
}

export function mountManualPoints({board, cameras, points = [], onChange, onUseOrigin, poseLabel = '输入的相机参数'}) {
  const frames = [...board.querySelectorAll('.mv-frame')];
  if (frames.length !== 2 || cameras.length !== 2) throw new Error('手工对应点需要两张相机照片。');
  const images = frames.map(frame => frame.querySelector('img'));
  let records = [...points], editing = null, active = false;
  const controller = new AbortController();
  const listener = {signal: controller.signal};
  const markers = frames.map(frame => {
    const layer = element('div', 'mp-marks');
    layer.setAttribute('aria-hidden', 'true');
    frame.append(layer);
    return layer;
  });
  const section = element('div', 'mp-toolbar');
  const toggle = button('手工标记同名点', () => activate(!active), 'mp-toggle');
  toggle.setAttribute('aria-pressed', 'false');
  const instruction = element('p', 'mp-instruction', '分别点击两张照片中的同一处细节，或在下方填写像素坐标。');
  instruction.hidden = true;
  section.append(toggle, instruction);
  board.before(section);

  const form = element('form', 'mp-form');
  form.hidden = true;
  const fields = element('div', 'mp-fields');
  const inputs = cameras.map((cam, i) => {
    const group = element('fieldset', 'mp-fieldset');
    group.append(element('legend', '', '照片 ' + letters[i] + ' · ' + cam.name));
    const row = element('div', 'mp-uv');
    const xy = ['u', 'v'].map((coord, axis) => {
      const label = element('label', '', coord + '（像素）');
      const input = element('input');
      Object.assign(input, {type: 'number', min: '0', max: String((axis ? cam.height : cam.width) - 1),
        step: 'any', inputMode: 'decimal', required: true});
      input.setAttribute('aria-label', '照片 ' + letters[i] + ' 的 ' + coord + ' 坐标');
      input.addEventListener('input', () => redraw());
      label.append(input);
      row.append(label);
      return input;
    });
    group.append(row);
    fields.append(group);
    return xy;
  });
  const choice = element('label', 'mp-choice');
  const confirm = element('input');
  confirm.type = 'checkbox';
  confirm.addEventListener('change', () => redraw());
  choice.append(confirm, document.createTextNode('使用已核实的相机参数计算三维位置'));
  const source = element('p', 'mp-source', '计算采用' + poseLabel + '。请核对位置、朝向和视场角。');
  const readout = element('output', 'mp-readout');
  readout.setAttribute('aria-live', 'polite');
  const save = element('button', 'mp-save', '保存对应点');
  save.type = 'submit';
  const actions = element('div', 'mp-actions');
  actions.append(save, button('清除当前标记', () => { resetDraft(); redraw(); }));
  form.append(fields, element('p', 'mp-source', '左上像素中心为 (0, 0)，u 向右，v 向下。'),
    choice, source, readout, actions);
  const collection = element('section', 'mp-collection');
  board.after(form, collection);

  function observations(record) {
    return cameras.map(cam => record.observations.find(obs => obs.cameraId === cam.id && obs.image === cam.image));
  }

  function currentUv() {
    return inputs.map(pair => pair.every(input => input.validity.valid && Number.isFinite(input.valueAsNumber))
      ? pair.map(input => input.valueAsNumber) : null);
  }

  function calculation(uv) {
    if (!confirm.checked || !uv.every(Boolean)) return null;
    return {poseLabel, cameras: cameras.map(manualCameraSnapshot),
      result: triangulateObservationPair(cameras[0], uv[0], cameras[1], uv[1])};
  }

  function resetDraft() {
    editing = null;
    form.reset();
    save.textContent = '保存对应点';
  }

  function activate(value) {
    active = value;
    board.classList.toggle('mp-selecting', value);
    toggle.setAttribute('aria-pressed', String(value));
    toggle.textContent = value ? '结束手工标记' : '手工标记同名点';
    instruction.hidden = form.hidden = !value;
    if (!value) resetDraft();
    redraw();
  }

  function drawMarkers(uv) {
    frames.forEach((frame, i) => {
      const layer = markers[i];
      layer.replaceChildren();
      if (!active) return;
      const area = photoBounds(images[i], cameras[i]);
      if (!area) return;
      const frameRect = frame.getBoundingClientRect();
      function mark(position, label, draft) {
        const target = element('span', draft ? 'mp-mark mp-draft' : 'mp-mark');
        target.dataset.label = label;
        target.style.left = (area.left - frameRect.left + (position[0] + 0.5) * area.scale) + 'px';
        target.style.top = (area.top - frameRect.top + (position[1] + 0.5) * area.scale) + 'px';
        layer.append(target);
      }
      for (const record of records) {
        const pair = observations(record);
        if (record.id !== editing && pair.every(Boolean)) mark(pair[i].uv, record.number, false);
      }
      if (uv[i]) mark(uv[i], '当前', true);
    });
  }

  function redraw() {
    const uv = currentUv();
    drawMarkers(uv);
    save.disabled = !uv.every(Boolean);
    source.hidden = !confirm.checked;
    const computed = calculation(uv);
    readout.hidden = !computed;
    readout.textContent = computed ? geometryText(computed, cameras) : '';
    readout.classList.toggle('mp-warning', Boolean(computed && !computed.result.ok));
  }

  function edit(record) {
    resetDraft();
    editing = record.id;
    observations(record).forEach((obs, i) => obs.uv.forEach((v, j) => { inputs[i][j].value = v; }));
    confirm.checked = Boolean(record.calculation);
    save.textContent = '保存修改';
    activate(true);
    inputs[0][0].focus();
  }

  function renderList() {
    const visible = records.filter(record => observations(record).every(Boolean));
    collection.replaceChildren();
    collection.hidden = !visible.length;
    if (!visible.length) return;
    collection.append(element('h3', '', '已保存的同名点'));
    const list = element('ul', 'mp-list');
    for (const record of visible) {
      const item = element('li', 'mp-record');
      const header = element('div', 'mp-record-head');
      const modify = button('编辑', () => edit(record));
      const remove = button('删除', () => {
        if (editing === record.id) resetDraft();
        records = records.filter(p => p.id !== record.id);
        renderList();
        redraw();
        onChange(records);
      });
      modify.setAttribute('aria-label', '编辑同名点 ' + record.number);
      remove.setAttribute('aria-label', '删除同名点 ' + record.number);
      header.append(element('strong', '', '同名点 ' + record.number));
      if (onUseOrigin) {
        const origin = button('设为场景原点', () => onUseOrigin(record));
        origin.title = '以该同名点为原点估计相机摆位';
        header.append(origin);
      }
      header.append(modify, remove);
      const coords = observations(record).map((obs, i) =>
        letters[i] + ' (' + obs.uv.map(v => pixels.format(v)).join(', ') + ') px').join('　');
      item.append(header, element('p', 'mp-coords', coords),
        element('p', 'mp-record-result', geometryText(record.calculation, cameras)));
      list.append(item);
    }
    collection.append(list);
  }

  frames.forEach((frame, i) => {
    frame.addEventListener('click', event => {
      if (!active) return;
      const cam = cameras[i], area = photoBounds(images[i], cam);
      if (!area) return;
      const dx = event.clientX - area.left, dy = event.clientY - area.top;
      if (dx < 0 || dx >= area.width || dy < 0 || dy >= area.height) return;
      const pixel = [dx, dy].map((d, axis) => Math.min((axis ? cam.height : cam.width) - 1,
        Math.max(0, d / area.scale - 0.5)));
      pixel.forEach((v, axis) => { inputs[i][axis].value = Number(v.toFixed(4)); });
      redraw();
    }, listener);
    images[i].addEventListener('load', redraw, listener);
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const uv = currentUv();
    if (!uv.every(Boolean)) return;
    const previous = records.find(p => p.id === editing);
    const number = previous?.number ?? records.reduce((max, p) => Math.max(max, p.number), 0) + 1;
    const record = {id: previous?.id ?? crypto.randomUUID(), number,
      observations: cameras.map((cam, i) => ({cameraId: cam.id, image: cam.image, uv: uv[i]})),
      calculation: calculation(uv)};
    records = previous ? records.map(p => p.id === previous.id ? record : p) : [...records, record];
    resetDraft();
    renderList();
    redraw();
    onChange(records);
  });
  const resize = new ResizeObserver(() => drawMarkers(currentUv()));
  for (const frame of frames) resize.observe(frame);
  renderList();
  redraw();
  return {destroy() {
    controller.abort();
    resize.disconnect();
    board.classList.remove('mp-selecting');
    for (const node of [section, form, collection, ...markers]) node.remove();
  }};
}
