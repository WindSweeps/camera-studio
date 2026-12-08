function node(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

export class PhotoViews {
  constructor({strip, overlay, imageUrl, onSelect}) {
    this.strip = strip;
    this.overlay = overlay;
    this.imageUrl = imageUrl;
    this.onSelect = onSelect;
    this.entries = new Map();
    this.active = null;
    this.rect = null;

    strip.classList.add('photo-views');
    strip.hidden = true;
    const picker = node('div', 'pv-picker');
    this.rail = node('div', 'pv-rail');
    this.rail.setAttribute('role', 'group');
    this.rail.setAttribute('aria-label', '实拍相机视角');
    this.rail.addEventListener('keydown', event => this.navigate(event));
    picker.append(node('span', 'pv-title', '实拍视角'), this.rail);

    this.controls = node('div', 'pv-controls');
    this.controls.hidden = true;
    const label = node('label', 'pv-blend', '原照叠加');
    this.slider = node('input', 'pv-slider');
    this.slider.type = 'range';
    this.slider.min = '0';
    this.slider.max = '100';
    this.slider.step = '1';
    this.slider.setAttribute('aria-label', '原照叠加强度');
    this.slider.addEventListener('input', () => this.setOpacity(this.slider.valueAsNumber));
    this.percentage = node('output', 'pv-percent');
    label.append(this.slider, this.percentage);
    const leave = node('button', 'pv-leave', '返回自由观察');
    leave.type = 'button';
    leave.addEventListener('click', () => {
      const entry = this.entries.get(this.active);
      this.onSelect(null);
      entry?.button.focus({preventScroll:true});
    });
    this.controls.append(label, leave);
    strip.append(picker, this.controls);

    overlay.classList.add('pv-overlay');
    overlay.hidden = true;
    overlay.setAttribute('aria-hidden', 'true');
    this.image = node('img', 'pv-original');
    this.image.alt = '';
    this.image.draggable = false;
    overlay.append(this.image);
    this.setOpacity(0);
  }

  update(cameras, selectedCameraId) {
    const current = new Set();
    const previousSource = this.entries.get(this.active)?.source;
    for (const camera of cameras) {
      const source = camera.image && this.imageUrl(camera);
      if (!source) continue;
      let entry = this.entries.get(camera.id);
      if (!entry) {
        const button = node('button', 'pv-thumb');
        button.type = 'button';
        button.dataset.cameraId = camera.id;
        button.addEventListener('click', () => this.onSelect(camera.id));
        const image = node('img', 'pv-thumbnail');
        image.alt = '';
        image.decoding = 'async';
        image.loading = 'lazy';
        const name = node('span', 'pv-name');
        button.append(image, name);
        entry = {button, image, name, source:null};
        this.entries.set(camera.id, entry);
      }
      if (entry.source !== source) {
        entry.image.src = source;
        entry.source = source;
      }
      entry.name.textContent = camera.name;
      entry.button.setAttribute('aria-label', `从${camera.name}的实拍视角观察`);
      entry.button.title = camera.name;
      const next = this.rail.children[current.size] || null;
      if (entry.button !== next) this.rail.insertBefore(entry.button, next);
      current.add(camera.id);
    }
    for (const [id, entry] of this.entries) {
      if (current.has(id)) continue;
      entry.button.remove();
      this.entries.delete(id);
    }
    this.strip.hidden = this.entries.size === 0;
    this.selected = selectedCameraId;
    if (this.active && !current.has(this.active)) {
      this.setView({cameraId:null, rect:null});
      this.onSelect(null);
    } else {
      if (this.active && previousSource !== this.entries.get(this.active)?.source) this.setOpacity(0);
      this.syncControls();
    }
  }

  setView({cameraId, rect}) {
    const changed = this.active !== cameraId;
    this.active = cameraId;
    this.rect = rect;
    if (changed) this.setOpacity(0);
    this.syncControls();
    if (cameraId) this.reveal(this.entries.get(cameraId)?.button);
  }

  syncControls() {
    const entry = this.entries.get(this.active);
    this.controls.hidden = !entry;
    const preferredId = this.entries.has(this.selected) ? this.selected : this.rail.firstElementChild?.dataset.cameraId;
    const focusId = entry ? this.active : preferredId;
    for (const [id, other] of this.entries) {
      other.button.setAttribute('aria-pressed', String(id === this.active));
      other.button.tabIndex = id === focusId ? 0 : -1;
    }
    this.overlay.hidden = !entry || !this.rect || this.rect.width <= 0 || this.rect.height <= 0;
    if (this.overlay.hidden) {
      if (!entry) this.image.removeAttribute('src');
      return;
    }
    if (this.image.getAttribute('src') !== entry.source) this.image.src = entry.source;
    const {left,top,width,height} = this.rect;
    Object.assign(this.image.style, {left:`${left}px`, top:`${top}px`, width:`${width}px`, height:`${height}px`});
  }

  setOpacity(value) {
    this.slider.value = String(value);
    this.percentage.textContent = `${value}%`;
    this.slider.setAttribute('aria-valuetext', `${value}%`);
    this.image.style.opacity = String(value / 100);
  }

  reveal(button) {
    if (!button) return;
    const track = this.rail.getBoundingClientRect();
    const tile = button.getBoundingClientRect();
    if (tile.left < track.left) this.rail.scrollLeft += tile.left - track.left;
    else if (tile.right > track.right) this.rail.scrollLeft += tile.right - track.right;
  }

  navigate(event) {
    const buttons = [...this.rail.children];
    const index = buttons.indexOf(event.target);
    if (index < 0 || !['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
    event.preventDefault();
    const last = buttons.length - 1;
    let target = index;
    if (event.key === 'Home') target = 0;
    if (event.key === 'End') target = last;
    if (event.key === 'ArrowLeft') target = Math.max(0, index - 1);
    if (event.key === 'ArrowRight') target = Math.min(last, index + 1);
    const button = buttons[target];
    button.focus({preventScroll:true});
    this.reveal(button);
    this.onSelect(button.dataset.cameraId);
  }
}
