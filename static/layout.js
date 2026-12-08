const byId = id => document.getElementById(id);
const SIDES = ['left', 'right', 'top', 'bottom', 'tabs'];
const OPPOSITE = { left: 'right', right: 'left', top: 'bottom', bottom: 'top', tabs: 'tabs' };
const DROP_TEXT = { left: '移动到左侧', right: '移动到右侧', top: '移动到上方', bottom: '移动到下方', tabs: '合并为选项卡' };
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
let activatePanel;

export function showPanel(id) {
  activatePanel?.(id);
}

export function setupLayout({storagePrefix='camera-studio',panelLabel='场景设置',widthShare}={}) {
  if (activatePanel) return;
  const workspace = byId('workspace');
  const divider = byId('divider');
  const tabs = byId('panel-tabs');
  const panels = [byId('inspector'), byId('viewer')];
  const buttons = [...tabs.querySelectorAll('[data-panel]')];
  const dialog = byId('layout-dialog');
  const choice = byId('layout-choice');
  const narrow = matchMedia('(max-width: 620px)');
  const key = name => `${storagePrefix}.layout.${narrow.matches ? 'narrow' : 'wide'}.${name}`;
  const read = name => localStorage.getItem(key(name));
  const save = (name, value) => localStorage.setItem(key(name), value);
  let layout, active, share, dragging;

  const horizontal = () => layout === 'left' || layout === 'right';
  const sizeKey = () => horizontal() ? 'width' : 'height';
  const reversed = () => layout === 'right' || layout === 'bottom';

  function setShare(value) {
    if (layout === 'tabs') return;
    const extent = horizontal() ? workspace.clientWidth : workspace.clientHeight;
    if (extent <= 0) return;
    const ideal = horizontal() ? 248 : 140;
    const min = Math.ceil(Math.max(18, Math.min(42, 100 * ideal / extent)));
    const max = Math.floor(Math.min(70, Math.max(56, 100 - 100 * ideal / extent)));
    share = clamp(value, min, max);
    workspace.style.setProperty('--share', `${share}%`);
    divider.setAttribute('aria-valuemin', min);
    divider.setAttribute('aria-valuemax', max);
    divider.setAttribute('aria-valuenow', Math.round(share));
    divider.setAttribute('aria-valuetext', `${panelLabel}占 ${Math.round(share)}%`);
  }

  function reflectPanels() {
    const grouped = layout === 'tabs';
    tabs.hidden = !grouped;
    divider.hidden = grouped;
    for (const panel of panels) {
      panel.hidden = grouped && panel.id !== active;
      if (grouped) {
        panel.setAttribute('role', 'tabpanel');
        panel.setAttribute('aria-labelledby', `layout-tab-${panel.id}`);
      } else {
        panel.removeAttribute('role');
        panel.removeAttribute('aria-labelledby');
      }
    }
    for (const button of buttons) {
      const selected = button.dataset.panel === active;
      button.setAttribute('aria-selected', String(selected));
      button.setAttribute('aria-pressed', String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
  }

  activatePanel = id => {
    if (!panels.some(panel => panel.id === id)) return;
    active = id;
    save('active', active);
    reflectPanels();
  };

  function applyLayout(mode) {
    layout = mode;
    workspace.dataset.layout = mode;
    choice.value = mode;
    divider.setAttribute('aria-orientation', horizontal() ? 'vertical' : 'horizontal');
    const storedShare = Number(read(sizeKey()));
    setShare(storedShare > 0 ? storedShare : horizontal() ? (widthShare ?? (workspace.clientWidth < 901 ? 36 : 31)) : 42);
    reflectPanels();
  }

  function restore() {
    active = read('active') === 'viewer' ? 'viewer' : 'inspector';
    const stored = read('mode');
    applyLayout(SIDES.includes(stored) ? stored : narrow.matches ? 'tabs' : 'left');
  }

  function changeMode(mode) {
    save('mode', mode);
    applyLayout(mode);
  }

  tabs.setAttribute('role', 'tablist');
  for (const button of buttons) {
    const id = button.dataset.panel;
    button.id = `layout-tab-${id}`;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', id);
    button.addEventListener('click', () => activatePanel(id));
    button.addEventListener('keydown', event => {
      let next;
      if (event.key === 'Home') next = buttons[0];
      if (event.key === 'End') next = buttons.at(-1);
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') next = buttons.find(other => other !== button);
      if (!next) return;
      event.preventDefault();
      activatePanel(next.dataset.panel);
      next.focus();
    });
  }

  for (const button of workspace.querySelectorAll('.layout-button')) {
    button.addEventListener('click', () => {
      active = button.closest('.panel').id;
      choice.value = layout;
      dialog.showModal();
      choice.focus();
    });
  }
  dialog.querySelector('form').addEventListener('submit', () => {
    save('active', active);
    changeMode(choice.value);
  });
  byId('layout-reset').addEventListener('click', () => {
    for (const category of ['wide', 'narrow']) {
      for (const item of ['active', 'mode', 'width', 'height']) localStorage.removeItem(`${storagePrefix}.layout.${category}.${item}`);
    }
    restore();
    dialog.close();
  });

  function clearDrop() {
    for (const panel of panels) delete panel.dataset.drop;
  }
  function dropSide(panel, event) {
    const rect = panel.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    const distances = { left: x, right: 1 - x, top: y, bottom: 1 - y };
    const side = Object.keys(distances).reduce((a, b) => distances[a] < distances[b] ? a : b);
    return distances[side] <= 0.25 ? side : 'tabs';
  }
  for (const panel of panels) {
    const handle = panel.querySelector('[data-drag]');
    handle.addEventListener('dragstart', event => {
      dragging = panel.id;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('application/x-camera-studio-panel', dragging);
    });
    handle.addEventListener('dragend', () => { dragging = null; clearDrop(); });
    panel.addEventListener('dragover', event => {
      if (!dragging || dragging === panel.id) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      panel.dataset.drop = DROP_TEXT[dropSide(panel, event)];
    });
    panel.addEventListener('dragleave', event => {
      if (!panel.contains(event.relatedTarget)) delete panel.dataset.drop;
    });
    panel.addEventListener('drop', event => {
      if (!dragging || dragging === panel.id) return;
      event.preventDefault();
      const side = dropSide(panel, event);
      const source = dragging;
      clearDrop();
      dragging = null;
      activatePanel(source);
      changeMode(source === 'inspector' ? side : OPPOSITE[side]);
    });
  }

  let resizePointer = null;
  function resizeFromPointer(event) {
    const rect = workspace.getBoundingClientRect();
    const fraction = horizontal() ? (event.clientX - rect.left) / rect.width : (event.clientY - rect.top) / rect.height;
    setShare((reversed() ? 1 - fraction : fraction) * 100);
  }
  function finishResize(event) {
    if (event.pointerId !== resizePointer) return;
    resizePointer = null;
    workspace.style.userSelect = '';
    save(sizeKey(), share);
  }
  divider.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.preventDefault();
    resizePointer = event.pointerId;
    divider.setPointerCapture(event.pointerId);
    divider.focus();
    workspace.style.userSelect = 'none';
  });
  divider.addEventListener('pointermove', event => {
    if (event.pointerId === resizePointer) resizeFromPointer(event);
  });
  divider.addEventListener('pointerup', finishResize);
  divider.addEventListener('lostpointercapture', finishResize);
  divider.addEventListener('keydown', event => {
    const less = horizontal() ? 'ArrowLeft' : 'ArrowUp';
    const more = horizontal() ? 'ArrowRight' : 'ArrowDown';
    if (![less, more, 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const step = (event.shiftKey ? 10 : 2) * (reversed() ? -1 : 1);
    setShare(event.key === 'Home' ? 0 : event.key === 'End' ? 100 : share + (event.key === more ? step : -step));
    save(sizeKey(), share);
  });
  narrow.addEventListener('change', restore);
  new ResizeObserver(() => { if (share) setShare(share); }).observe(workspace);
  restore();
}
