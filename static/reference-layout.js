function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function centimeters(meters) {
  return meters == null ? '' : String(Number((meters * 100).toPrecision(15)));
}

function placementFields(camera, observation, previous, index) {
  const group = node('fieldset', 'rl-camera');
  const letter = String.fromCharCode(65 + index);
  group.append(node('legend', '', '照片 ' + letter + ' · ' + camera.name));
  const [u, v] = observation.uv;
  const formatPixel = n => Number(n.toFixed(3));
  group.append(node('p', 'rl-pixel', '所选像素 (' + formatPixel(u) + ', ' + formatPixel(v) + ')'));
  const issue = node('p', 'rl-error');
  issue.id = 'rl-error-' + index;
  issue.setAttribute('role', 'alert');
  issue.hidden = true;

  function field(row, labelText, inputType, value) {
    const label = node('label', '', labelText);
    const input = node('input');
    input.type = inputType;
    if (inputType === 'number') {
      input.step = 'any';
      input.inputMode = 'decimal';
    }
    input.value = value;
    label.append(input);
    row.append(label);
    return input;
  }

  const xyz = node('div', 'rl-xyz');
  const position = ['X（厘米）', 'Y（厘米）', 'Z（厘米）'].map((label, axis) =>
    field(xyz, label, 'number', centimeters(previous?.position?.[axis])));
  const lens = node('div', 'rl-measures');
  const distance = field(lens, '距原点的距离（厘米）', 'number', centimeters(previous?.distanceMeters));
  const fov = field(lens, '水平视场角（°）', 'number', previous?.fov ?? '');
  group.append(xyz, lens);
  const note = field(group, '拍摄方向备注', 'text', previous?.note ?? '');
  group.append(issue);

  function report(input, message) {
    issue.textContent = message;
    issue.hidden = false;
    input.setAttribute('aria-invalid', 'true');
    input.setAttribute('aria-describedby', issue.id);
    input.focus();
    return null;
  }

  function clearIssue() {
    issue.hidden = true;
    for (const input of group.querySelectorAll('[aria-invalid]')) {
      input.removeAttribute('aria-invalid');
      input.removeAttribute('aria-describedby');
    }
  }
  group.addEventListener('input', clearIssue);

  function read() {
    clearIssue();
    for (const input of [...position, distance, fov]) {
      if (input.validity.badInput || (input.value !== '' && !Number.isFinite(input.valueAsNumber))) {
        return report(input, '请填写有效的数值。');
      }
    }
    let center = null;
    if (position.some(input => input.value !== '')) {
      const missing = position.find(input => input.value === '');
      if (missing) return report(missing, '请完整填写 X、Y、Z 坐标，或将三项全部留空。');
      center = position.map(input => input.valueAsNumber / 100);
      if (center.every(x => x === 0)) return report(position[0], '相机位置与场景原点重合，请核对坐标。');
    }
    const distanceMeters = distance.value === '' ? null : distance.valueAsNumber / 100;
    if (distanceMeters !== null && distanceMeters <= 0) return report(distance, '相机到原点的距离应大于零。');
    const angle = fov.value === '' ? null : fov.valueAsNumber;
    if (angle !== null && (angle <= 0 || angle >= 180)) return report(fov, '水平视场角应大于 0° 且小于 180°。');
    return {cameraId:camera.id, position:center, distanceMeters, fov:angle, note:note.value.trim()};
  }
  return {group, read};
}

export function openReferenceLayout({record, cameras, previous, onSave}) {
  const byId = new Map(cameras.map(camera => [camera.id, camera]));
  const stored = previous?.recordId === record.id ? previous.placements : [];
  const sections = record.observations.map((observation, i) => {
    const camera = byId.get(observation.cameraId);
    if (!camera || camera.image !== observation.image) throw new Error('对应点的相机或照片已变更。');
    return placementFields(camera, observation, stored.find(p => p.cameraId === camera.id), i);
  });
  const dialog = node('dialog', 'reference-layout');
  const title = node('h2', '', '以同名点 ' + record.number + ' 为场景原点');
  title.id = 'reference-layout-title';
  title.tabIndex = -1;
  title.autofocus = true;
  dialog.setAttribute('aria-labelledby', title.id);
  const intro = node('p', 'rl-intro', '以所选细节为 (0, 0, 0)，X 向右、Y 向上、Z 朝向观察者。填写各台相机相对原点的位置，单位为厘米。');
  const details = node('p', 'rl-intro', '也可以单独记录距离或拍摄方向。未知视场角可留空，保存后可在三维视图查看已填写位置的相机。');
  const form = node('form', 'rl-form');
  form.noValidate = true;
  const body = node('div', 'rl-inputs');
  body.append(...sections.map(section => section.group));
  const actions = node('div', 'dialog-actions');
  const cancel = node('button', '', '取消');
  cancel.type = 'button';
  cancel.addEventListener('click', () => dialog.close());
  const save = node('button', 'primary', '保存摆位');
  save.type = 'submit';
  actions.append(cancel, save);
  const heading = node('header', 'rl-heading');
  heading.append(title, intro, details);
  form.append(heading, body, actions);
  dialog.append(form);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const placements = [];
    for (const section of sections) {
      const placement = section.read();
      if (!placement) return;
      placements.push(placement);
    }
    dialog.close();
    onSave({recordId:record.id, placements});
  });
  dialog.addEventListener('close', () => dialog.remove(), {once:true});
  document.body.append(dialog);
  dialog.showModal();
}
