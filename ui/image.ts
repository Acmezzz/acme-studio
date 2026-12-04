import { Channel, convertFileSrc, invoke } from '@tauri-apps/api/core';

function el<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

type Mode = 'text' | 'layout' | 'edit';
type Bounds = { x: number; y: number; w: number; h: number };
type Box = Bounds & { kind: 'text' | 'object'; text: string; caption?: string };
type Preview = { path: string; width: number; height: number; seed: number };

const workspace = document.querySelectorAll<HTMLButtonElement>('[data-workspace]');
const modes = document.querySelectorAll<HTMLButtonElement>('[data-mode]');
const form = el<HTMLFormElement>('image-form');
const prompt = el<HTMLTextAreaElement>('image-prompt');
const negative = el<HTMLTextAreaElement>('image-negative');
const steps = el<HTMLInputElement>('image-steps');
const slg = el<HTMLInputElement>('image-slg');
const source = el<HTMLInputElement>('image-source');
const sourcePreview = el<HTMLImageElement>('source-preview');
const ratio = el<HTMLSelectElement>('image-ratio');
const sourceRatio = ratio.options[0];
const customRatio = ratio.options[ratio.options.length - 1];
const width = el<HTMLInputElement>('image-width');
const height = el<HTMLInputElement>('image-height');
const editor = el<HTMLFieldSetElement>('layout-editor');
const layout = el('layout-items');
const board = el('layout-board');
const status = el('image-status');
const output = el<HTMLImageElement>('image-output');
const exportButton = el<HTMLButtonElement>('image-export');
const exportDialog = el<HTMLDialogElement>('image-export-dialog');
const name = el<HTMLInputElement>('png-name');
let mode: Mode = 'text';
let busy = false;
let sourceUrl = '';
let preview: Preview | undefined;

function readSettings() {
  return { prompt: prompt.value, negative: negative.value, steps: steps.value, slg: slg.checked,
    ratio: ratio.value, width: width.value, height: height.value };
}

const settings = {
  text: readSettings(),
  layout: readSettings(),
  edit: { ...readSettings(), negative: 'nsfw, ' + negative.value, steps: '30', ratio: 'source' },
};

function message(target: HTMLElement, text: string, error = false) {
  target.textContent = text;
  target.classList.toggle('error', error);
}

workspace.forEach(button => button.addEventListener('click', () => {
  const image = button.dataset.workspace === 'image';
  el('sound-workspace').hidden = image;
  el('image-workspace').hidden = !image;
  workspace.forEach(item => item.setAttribute('aria-pressed', String(item === button)));
}));

modes.forEach(button => button.addEventListener('click', () => {
  const next = button.dataset.mode as Mode;
  if (next === mode) return;
  settings[mode] = readSettings();
  mode = next;
  const values = settings[mode];
  prompt.value = values.prompt;
  negative.value = values.negative;
  steps.value = values.steps;
  slg.checked = values.slg;
  modes.forEach(item => item.setAttribute('aria-pressed', String(item === button)));
  editor.hidden = editor.disabled = mode !== 'layout';
  const editing = mode === 'edit';
  el('image-source-field').hidden = !editing;
  source.required = editing;
  sourceRatio.hidden = sourceRatio.disabled = !editing;
  ratio.value = values.ratio;
  width.value = values.width;
  height.value = values.height;
  el('image-prompt-label').textContent = editing ? '正向提示词（编辑指令）' : '正向提示词';
  prompt.placeholder = editing ? '例如：把背景换成深绿色，保留人物和构图。' : '描述主体、构图、光线和风格。';
  applyRatio();
}));

source.addEventListener('change', () => {
  if (sourceUrl) URL.revokeObjectURL(sourceUrl);
  const file = source.files?.[0];
  sourceUrl = file ? URL.createObjectURL(file) : '';
  sourcePreview.hidden = !file;
  if (file) sourcePreview.src = sourceUrl;
  else {
    sourcePreview.removeAttribute('src');
    if (ratio.value === 'source') applyRatio();
  }
});
sourcePreview.addEventListener('load', () => { if (ratio.value === 'source') applyRatio(); });

function applyRatio() {
  if (ratio.value !== 'custom') {
    const [w, h] = ratio.value === 'source'
      ? [sourcePreview.naturalWidth || 1, sourcePreview.naturalHeight || 1]
      : ratio.value.split(':').map(Number);
    const scale = 1024 / Math.sqrt(w * h);
    const align = (size: number) => Math.max(16, Math.min(16384, Math.round(size * scale / 16) * 16));
    width.valueAsNumber = align(w);
    height.valueAsNumber = align(h);
  }
  updateCanvasSize();
}

function updateCanvasSize() {
  if (!width.validity.valid || !height.validity.valid) return;
  const w = width.valueAsNumber;
  const h = height.valueAsNumber;
  let a = w, b = h;
  while (b) [a, b] = [b, a % b];
  customRatio.textContent = `自定义 · ${w / a}:${h / a}`;
  board.style.aspectRatio = `${w} / ${h}`;
  board.style.maxWidth = `${288 * w / h}px`;
}

ratio.addEventListener('change', applyRatio);
for (const size of [width, height]) {
  size.addEventListener('input', () => {
    ratio.value = 'custom';
    updateCanvasSize();
  });
}

const positions = [['x', '左'], ['y', '上'], ['w', '宽'], ['h', '高']] as const;
let activeBox: HTMLFieldSetElement | undefined;

function addBox(kind: Box['kind']) {
  const field = document.createElement('fieldset');
  field.dataset.kind = kind;
  field.className = 'layout-box';
  const title = document.createElement('legend');
  title.textContent = kind === 'text' ? '文字框' : '物体框';
  const text = document.createElement('input');
  text.dataset.key = 'text';
  text.placeholder = kind === 'text' ? '填写要显示的文字' : '描述框内物体';
  text.setAttribute('aria-label', text.placeholder);
  field.append(title, text);
  if (kind === 'text') {
    const caption = document.createElement('input');
    caption.dataset.key = 'caption';
    caption.placeholder = '字体、颜色等（可选）';
    caption.setAttribute('aria-label', caption.placeholder);
    field.append(caption);
  }
  const grid = document.createElement('div');
  grid.className = 'box-positions';
  positions.forEach(([key, label]) => {
    const item = document.createElement('label');
    item.textContent = label + ' %';
    const input = document.createElement('input');
    input.type = 'number';
    input.min = key === 'x' || key === 'y' ? '0' : '1';
    input.max = '100';
    input.dataset.key = key;
    input.value = key === 'x' ? '10' : key === 'y' ? (kind === 'text' ? '10' : '35') : key === 'w' ? '80' : (kind === 'text' ? '20' : '55');
    item.append(input);
    grid.append(item);
  });
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = '删除';
  remove.addEventListener('click', () => {
    if (activeBox === field) activeBox = undefined;
    field.remove();
    updateBoard();
  });
  field.append(grid, remove);
  layout.append(field);
  updateBoard();
  text.focus();
}

function boxField(field: HTMLFieldSetElement, key: string) {
  return field.querySelector<HTMLInputElement>(`[data-key="${key}"]`)!;
}

function bounds(field: HTMLFieldSetElement): Bounds {
  return { x: Number(boxField(field, 'x').value), y: Number(boxField(field, 'y').value),
    w: Number(boxField(field, 'w').value), h: Number(boxField(field, 'h').value) };
}

function boxes(): Box[] {
  return Array.from(layout.querySelectorAll<HTMLFieldSetElement>('.layout-box'), field => ({
    ...bounds(field), kind: field.dataset.kind as Box['kind'],
    text: boxField(field, 'text').value, caption: boxField(field, 'caption')?.value,
  }));
}

function placeBox(mark: HTMLElement, { x, y, w, h }: Bounds) {
  mark.style.left = x + '%';
  mark.style.top = y + '%';
  mark.style.width = w + '%';
  mark.style.height = h + '%';
}

function selectBox(field: HTMLFieldSetElement) {
  activeBox = field;
  Array.from(board.children).forEach((mark, index) =>
    mark.classList.toggle('selected', layout.children[index] === field));
}

function updateBoard() {
  board.replaceChildren(...boxes().map((box, index) => {
    const title = `${index + 1} · ${box.kind === 'text' ? '文字框' : '物体框'}`;
    const field = layout.children[index];
    field.querySelector('legend')!.textContent = title;
    const mark = document.createElement('div');
    mark.classList.add('layout-mark', box.kind);
    mark.classList.toggle('selected', field === activeBox);
    mark.dataset.index = String(index);
    const label = document.createElement('span');
    label.textContent = box.text.trim() || title;
    const handle = document.createElement('i');
    handle.className = 'box-handle';
    mark.append(label, handle);
    placeBox(mark, box);
    return mark;
  }));
}

let drag: { id: number; startX: number; startY: number; canvas: DOMRect;
  original: Bounds; field: HTMLFieldSetElement; mark: HTMLElement; resize: boolean } | undefined;

board.addEventListener('pointerdown', event => {
  if (busy || drag || event.button !== 0) return;
  const target = event.target as HTMLElement;
  const mark = target.closest<HTMLElement>('.layout-mark');
  if (!mark) return;
  const field = layout.children[Number(mark.dataset.index)] as HTMLFieldSetElement;
  selectBox(field);
  drag = { id: event.pointerId, startX: event.clientX, startY: event.clientY, canvas: board.getBoundingClientRect(),
    original: bounds(field), field, mark, resize: target.classList.contains('box-handle') };
  board.dataset.drag = drag.resize ? 'resize' : 'move';
  board.setPointerCapture(event.pointerId);
  event.preventDefault();
});

function dragBounds(original: Bounds, dx: number, dy: number, resize: boolean): Bounds {
  const { x, y, w, h } = original;
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
  return resize
    ? { x, y, w: clamp(w + dx, 1, 100 - x), h: clamp(h + dy, 1, 100 - y) }
    : { x: clamp(x + dx, 0, 100 - w), y: clamp(y + dy, 0, 100 - h), w, h };
}

board.addEventListener('pointermove', event => {
  if (!drag || drag.id !== event.pointerId) return;
  const dx = Math.round((event.clientX - drag.startX) * 100 / drag.canvas.width);
  const dy = Math.round((event.clientY - drag.startY) * 100 / drag.canvas.height);
  const next = dragBounds(drag.original, dx, dy, drag.resize);
  const { field, mark } = drag;
  positions.forEach(([key]) => { boxField(field, key).valueAsNumber = next[key]; });
  placeBox(mark, next);
});

board.addEventListener('lostpointercapture', event => {
  if (drag?.id !== event.pointerId) return;
  drag = undefined;
  delete board.dataset.drag;
});

document.querySelectorAll<HTMLButtonElement>('[data-add-box]').forEach(button =>
  button.addEventListener('click', () => addBox(button.dataset.addBox as Box['kind'])));
layout.addEventListener('input', updateBoard);
layout.addEventListener('focusin', event => {
  const field = (event.target as HTMLElement).closest<HTMLFieldSetElement>('.layout-box');
  if (field) selectBox(field);
});
updateCanvasSize();

function encodeImage(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('无法读取参考图。'));
    reader.readAsDataURL(file);
  });
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  const file = source.files?.[0];
  const controls = form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement>('input, textarea, select, button');
  busy = true;
  controls.forEach(control => { control.disabled = true; });
  exportButton.disabled = true;
  message(status, '正在准备…');
  try {
    if (mode === 'edit' && (!file || file.size > 20 * 1024 * 1024)) throw new Error('请选择一张 20 MB 以内的参考图。');
    if (ratio.value === 'source') {
      await sourcePreview.decode();
      applyRatio();
    }
    const progress = new Channel<string>();
    progress.onmessage = stage => message(status, stage);
    preview = await invoke<Preview>('generate_image', {
      data: { mode, prompt: prompt.value, negative_prompt: negative.value, slg: slg.checked,
        steps: steps.valueAsNumber, width: width.valueAsNumber, height: height.valueAsNumber,
        boxes: mode === 'layout' ? boxes() : undefined,
        source: mode === 'edit' && file ? await encodeImage(file) : undefined },
      progress,
    });
    output.src = convertFileSrc(preview.path);
    output.hidden = false;
    el('image-empty').hidden = true;
    el('image-size').textContent = `${preview.width} × ${preview.height}`;
    name.value = 'image-' + Date.now();
    message(el('image-result-status'), '');
    message(status, '');
  } catch (error) {
    message(status, String(error), true);
  } finally {
    busy = false;
    controls.forEach(control => { control.disabled = false; });
    exportButton.disabled = !preview;
  }
});

const save = el<HTMLButtonElement>('png-save');
exportButton.addEventListener('click', () => {
  message(el('png-error'), '');
  exportDialog.showModal();
  name.select();
});
el('png-close').addEventListener('click', () => exportDialog.close());
el<HTMLFormElement>('png-export').addEventListener('submit', async event => {
  event.preventDefault();
  if (save.disabled) return;
  save.disabled = true;
  try {
    const path = await invoke<string>('export_image', { name: name.value });
    exportDialog.close();
    message(el('image-result-status'), '已保存：' + path.split(/[\\/]/).pop());
  } catch (error) {
    message(el('png-error'), String(error), true);
  } finally {
    save.disabled = false;
  }
});
