import { mountManualPoints } from './manual-points.js';

const number = new Intl.NumberFormat('zh-CN');
const decimal = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 1});
const ns = 'http://www.w3.org/2000/svg';
const lineLimit = 14;
const reasonTitles = {
  partial: '部分相机缺少有效匹配', insufficient_features: '照片中的特征点不足',
  insufficient_matches: '两张照片之间的候选匹配不足', coincident_centers: '相机位置重合',
  low_parallax: '相机之间的视差不足', pose_inconsistent: '相机位姿与照片匹配不一致',
  insufficient_tracks: '可用于三角测量的匹配不足',
};

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, action) {
  const node = element('button', '', label);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function svgElement(tag, attributes) {
  const node = document.createElementNS(ns, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

function photoProjection(img, camera, boardRect) {
  if (img.naturalWidth !== camera.width || img.naturalHeight !== camera.height) return null;
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const scale = Math.min(rect.width / camera.width, rect.height / camera.height);
  const left = rect.left - boardRect.left + (rect.width - camera.width * scale) / 2;
  const top = rect.top - boardRect.top + (rect.height - camera.height * scale) / 2;
  // 标定坐标的原点在第一个像素的中心，图像边界与其相差半个像素。
  return uv => [left + (uv[0] + 0.5) * scale, top + (uv[1] + 0.5) * scale];
}

function pairedPhotos(cameras, diagnostics) {
  const byId = new Map(cameras.map(cam => [cam.id, cam]));
  const pairs = [];
  for (const pair of diagnostics?.pairs || []) {
    const [left, right] = pair.cameras.map(id => byId.get(id));
    if (left && right) pairs.push({left, right, data: pair});
  }
  if (pairs.length) return pairs;
  const photos = cameras.filter(cam => cam.image);
  for (let i = 0; i < photos.length; i++) {
    for (let j = i + 1; j < photos.length; j++) pairs.push({left: photos[i], right: photos[j], data: null});
  }
  return pairs;
}

export class MatchView {
  constructor(container, {imageUrl, onEditCamera, getManualPoints, onManualChange, onUseOrigin}) {
    this.container = container;
    this.imageUrl = imageUrl;
    this.onEditCamera = onEditCamera;
    this.getManualPoints = getManualPoints;
    this.onManualChange = onManualChange;
    this.onUseOrigin = onUseOrigin;
    this.container.classList.add('match-view');
    this.resize = new ResizeObserver(() => this.draw());
    this.resize.observe(container);
  }

  update(cameras, diagnostics, selectedId) {
    const previous = this.pair;
    const selectedChanged = selectedId !== this.selectedId;
    this.selectedId = selectedId;
    this.diagnostics = diagnostics;
    this.pairs = pairedPhotos(cameras, diagnostics);
    const includesSelection = pair => pair.left.id === selectedId || pair.right.id === selectedId;
    const previousIndex = this.pairs.findIndex(pair => pair.left.id === previous?.left.id && pair.right.id === previous?.right.id);
    let index = previousIndex;
    if (index < 0 || (selectedChanged && !includesSelection(this.pairs[index]))) {
      const candidates = this.pairs.filter(includesSelection);
      const best = (candidates.length ? candidates : this.pairs).reduce((best, pair) =>
        !best || (pair.data?.verifiedMatches || 0) > (best.data?.verifiedMatches || 0) ? pair : best, null);
      index = this.pairs.indexOf(best);
    }
    if (this.board) this.resize.unobserve(this.board);
    this.manual?.destroy();
    this.manual = null;
    this.board = null;
    this.pair = null;
    this.container.replaceChildren();
    const notice = reasonTitles[diagnostics?.reasonCode];
    if (notice || diagnostics?.advice && diagnostics.reasonCode !== 'ok') {
      const message = element('aside', 'mv-notice');
      if (notice) message.append(element('strong', '', notice));
      if (diagnostics.advice) message.append(element('p', '', diagnostics.advice));
      this.container.append(message);
    }
    if (index < 0) {
      const empty = element('div', 'mv-empty');
      empty.append(element('h3', '', '需要两张不同视角的照片'),
        element('p', '', '为两台相机分别导入同一场景的照片，即可检查它们的匹配关系。'));
      for (const cam of cameras.filter(camera => !camera.image)) {
        empty.append(button(`设置${cam.name}`, () => this.onEditCamera(cam.id)));
      }
      this.container.append(empty);
      return;
    }

    const toolbar = element('div', 'mv-toolbar');
    const label = element('label', 'mv-pair-label', '照片组合');
    this.pairSelect = element('select');
    for (const [i, pair] of this.pairs.entries()) {
      this.pairSelect.add(new Option(`${pair.left.name}  /  ${pair.right.name}`, String(i)));
    }
    this.pairSelect.addEventListener('change', () => this.showPair(Number(this.pairSelect.value)));
    label.append(this.pairSelect);
    this.filterBox = element('div', 'mv-filter');
    this.filterBox.setAttribute('role', 'group');
    this.filterBox.setAttribute('aria-label', '匹配点筛选');
    this.filterButtons = ['通过检验', '全部候选'].map((text, i) => {
      const node = button(text, () => this.showSamples(i === 0 ? 'verified' : 'all'));
      this.filterBox.append(node);
      return node;
    });
    toolbar.append(label, this.filterBox);
    this.body = element('div', 'mv-body');
    this.container.append(toolbar, this.body);
    this.showPair(index);
  }

  showPair(index) {
    this.manual?.destroy();
    if (this.board) this.resize.unobserve(this.board);
    this.pair = this.pairs[index];
    this.pairSelect.value = String(index);
    this.body.replaceChildren();
    const {left, right, data} = this.pair;
    this.samples = Array.isArray(data?.samples) ? data.samples : [];
    this.filterBox.hidden = !this.samples.length;
    if (data) {
      const metrics = element('dl', 'mv-metrics');
      for (const [label, value] of [['候选匹配', data.mutualMatches], ['通过几何检验', data.verifiedMatches], ['稠密空间点', data.stereoPoints]]) {
        if (!Number.isFinite(value)) continue;
        const item = element('div');
        item.append(element('dt', '', label), element('dd', '', number.format(value)));
        metrics.append(item);
      }
      const summary = element('div', 'mv-summary');
      summary.append(metrics);
      if (this.diagnostics.poseSource === 'input' || this.diagnostics.poseSource === 'recovered') {
        const source = this.diagnostics.poseSource === 'recovered' ? '照片估计的相机位姿' : '输入的相机位姿';
        summary.append(element('span', 'mv-pose', `几何检验采用${source}`));
      }
      this.body.append(summary);
    }
    this.board = element('div', 'mv-board');
    this.images = [];
    for (const [i, camera] of [left, right].entries()) {
      const letter = i === 0 ? 'A' : 'B';
      const figure = element('figure', 'mv-figure');
      const caption = element('figcaption');
      const name = element('strong', 'mv-camera-name', camera.name);
      name.title = camera.name;
      const edit = button('编辑相机', () => this.onEditCamera(camera.id));
      edit.setAttribute('aria-label', `编辑${camera.name}`);
      caption.append(element('span', 'mv-letter', letter), name, edit);
      const frame = element('div', 'mv-frame');
      const img = element('img');
      img.alt = `${camera.name}的照片`;
      img.draggable = false;
      const source = camera.image && this.imageUrl(camera);
      const unavailable = element('span', 'mv-unavailable', '请重新导入这台相机的照片');
      unavailable.hidden = Boolean(source);
      img.addEventListener('load', () => {
        if (img.naturalWidth !== camera.width || img.naturalHeight !== camera.height) {
          unavailable.textContent = '照片尺寸与匹配坐标的标定尺寸不同';
          unavailable.hidden = false;
        }
        this.draw();
      });
      img.addEventListener('error', () => { unavailable.hidden = false; this.draw(); });
      if (source) img.src = source;
      this.images.push(img);
      frame.append(img, unavailable);
      const keypoints = this.diagnostics?.keypointsByCamera?.[camera.id];
      const meta = element('div', 'mv-image-meta', `${camera.width} × ${camera.height} px` +
        (Number.isFinite(keypoints) ? ` · ${number.format(keypoints)} 个特征点` : ''));
      figure.append(caption, frame, meta);
      this.board.append(figure);
    }
    this.overlay = svgElement('svg', {class: 'mv-overlay', 'aria-hidden': 'true'});
    this.overlay.addEventListener('click', event => {
      const hit = event.target.closest('[data-sample]');
      if (hit) this.selectSample(Number(hit.dataset.sample));
    });
    this.board.append(this.overlay);
    this.body.append(this.board);
    this.resize.observe(this.board);
    this.manual = mountManualPoints({board:this.board, cameras:[left, right],
      points:this.getManualPoints(), onChange:this.onManualChange, onUseOrigin:this.onUseOrigin,
      poseLabel:this.diagnostics?.poseSource === 'recovered' ? '照片校正后的相机参数' : '输入的相机参数'});
    if (!this.samples.length) {
      let message = '开始重建后，这里会显示两张照片之间的对应点。';
      if (data && !Array.isArray(data.samples)) message = '这次重建没有保存像素坐标。请再次开始重建以查看匹配连线。';
      else if (data && data.mutualMatches === 0) message = '这组照片没有找到双向候选匹配。请检查照片中是否有重叠且纹理清晰的区域。';
      else if (data) message = '这组照片没有保存可显示的匹配样本。请选择其他照片组合。';
      this.body.append(element('p', 'mv-note', message));
      return;
    }
    const inspector = element('div', 'mv-inspector');
    const navigation = element('div', 'mv-nav');
    const previous = button('上一处', () => this.moveSelection(-1));
    const next = button('下一处', () => this.moveSelection(1));
    this.indexSelect = element('select');
    this.indexSelect.setAttribute('aria-label', '选择匹配样本');
    this.indexSelect.addEventListener('change', () => this.selectSample(Number(this.indexSelect.value)));
    this.indexSelect.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      if (event.key === 'Home') this.selectSample(this.indices[0]);
      else if (event.key === 'End') this.selectSample(this.indices.at(-1));
      else this.moveSelection(event.key === 'ArrowRight' ? 1 : -1);
    });
    navigation.append(previous, this.indexSelect, next);
    this.coordinateReadout = element('output', 'mv-coordinates');
    this.coordinateReadout.setAttribute('aria-live', 'polite');
    this.drawInfo = element('p', 'mv-note');
    inspector.append(navigation, this.coordinateReadout, this.drawInfo);
    this.body.append(inspector);
    this.showSamples(this.samples.some(sample => sample.verified) ? 'verified' : 'all');
  }

  showSamples(filter) {
    this.filter = filter;
    this.indices = this.samples.flatMap((sample, i) => (filter === 'all' || sample.verified) ? [i] : []);
    this.filterButtons[0].setAttribute('aria-pressed', String(filter === 'verified'));
    this.filterButtons[1].setAttribute('aria-pressed', String(filter === 'all'));
    this.filterButtons[0].disabled = !this.samples.some(sample => sample.verified);
    const options = this.indices.map((index, order) => new Option(`匹配 ${order + 1} / ${this.indices.length}`, String(index)));
    this.indexSelect.replaceChildren(...options);
    this.selectSample(this.indices.includes(this.selectedSample) ? this.selectedSample : this.indices[0]);
  }

  moveSelection(delta) {
    const index = this.indices.indexOf(this.selectedSample);
    this.selectSample(this.indices[(index + delta + this.indices.length) % this.indices.length]);
  }

  selectSample(index) {
    this.selectedSample = index;
    this.indexSelect.value = String(index);
    const sample = this.samples[index];
    this.coordinateReadout.replaceChildren();
    const kind = element('span', `mv-status ${sample.verified ? 'mv-pass' : 'mv-reject'}`, sample.verified ? '通过几何检验' : '未通过几何检验');
    const coords = (id, uv) => element('span', 'mv-uv', `${id} (${decimal.format(uv[0])}, ${decimal.format(uv[1])}) px`);
    this.coordinateReadout.append(kind, coords('A', sample.a), coords('B', sample.b));
    this.draw();
  }

  draw() {
    if (!this.board || !this.samples?.length || !this.board.contains(this.overlay)) return;
    this.overlay.replaceChildren();
    const rect = this.board.getBoundingClientRect();
    const [a, b] = [this.pair.left, this.pair.right].map((cam, i) => photoProjection(this.images[i], cam, rect));
    if (!a || !b || !this.indices?.length) return;
    this.overlay.setAttribute('viewBox', `0 0 ${rect.width} ${rect.height}`);
    // 选择分布在采样序列各处的连线，并把当前选中的对应点放在最上层。
    const limit = Math.min(lineLimit, this.indices.length);
    const subset = new Set([this.selectedSample]);
    for (const passed of [true, false]) {
      const first = this.indices.find(index => this.samples[index].verified === passed);
      if (first !== undefined) subset.add(first);
    }
    for (let i = 0; i < limit && subset.size < limit; i++) {
      subset.add(this.indices[Math.round(i * (this.indices.length - 1) / Math.max(1, limit - 1))]);
    }
    const order = [...subset].filter(index => index !== this.selectedSample);
    order.push(this.selectedSample);
    for (const index of order) {
      const sample = this.samples[index];
      const [x1, y1] = a(sample.a), [x2, y2] = b(sample.b);
      const selected = index === this.selectedSample;
      const group = svgElement('g', {class: `mv-link ${sample.verified ? 'mv-pass' : 'mv-reject'}${selected ? ' mv-selected' : ''}`, 'data-sample': index});
      const segment = {x1, y1, x2, y2};
      if (selected) group.append(svgElement('line', {...segment, class: 'mv-halo'}));
      group.append(svgElement('line', {...segment, class: 'mv-stroke'}), svgElement('line', {...segment, class: 'mv-hit'}));
      for (const [x,y] of [[x1,y1], [x2,y2]]) {
        group.append(svgElement('circle', {cx:x, cy:y, r:selected ? 5.5 : 3.3, class:'mv-dot'}));
        group.append(svgElement('circle', {cx:x, cy:y, r:8, class:'mv-hit-dot'}));
      }
      this.overlay.append(group);
    }
    const legend = this.filter === 'all' && this.samples.some(sample => !sample.verified) ? '虚线表示未通过几何检验。' : '';
    this.drawInfo.textContent = `${this.indices.length} 个匹配样本，图中显示 ${order.length} 条连线。${legend}`;
  }
}
