import { Channel, convertFileSrc, invoke } from '@tauri-apps/api/core';

function el<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

type Mode = 'text' | 'layout' | 'edit';
type Box = { kind: 'text' | 'object'; text: string; caption?: string; x: number; y: number; w: number; h: number };
type Preview = { path: string; width: number; height: number; seed: number };

const workspace = document.querySelectorAll<HTMLButtonElement>('[data-workspace]');
const modes = document.querySelectorAll<HTMLButtonElement>('[data-mode]');
const form = el<HTMLFormElement>('image-form');
const prompt = el<HTMLTextAreaElement>('image-prompt');
const source = el<HTMLInputElement>('image-source');
const sourcePreview = el<HTMLImageElement>('source-preview');
const ratio = el<HTMLSelectElement>('image-ratio');
const layout = el('layout-items');
const board = document.querySelector<SVGSVGElement>('#layout-board')!;
const status = el('image-status');
const output = el<HTMLImageElement>('image-output');
const exportButton = el<HTMLButtonElement>('image-export');
const exportDialog = el<HTMLDialogElement>('image-export-dialog');
const name = el<HTMLInputElement>('png-name');
let mode: Mode = 'text';
let busy = false;
let sourceUrl = '';
let preview: Preview | undefined;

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
  mode = button.dataset.mode as Mode;
  modes.forEach(item => item.setAttribute('aria-pressed', String(item === button)));
  el('layout-editor').hidden = mode !== 'layout';
  el('image-source-field').hidden = mode !== 'edit';
  source.required = mode === 'edit';
  el('image-prompt-label').textContent = mode === 'edit' ? '编辑指令' : '画面描述';
  prompt.placeholder = mode === 'edit' ? '例如：把背景换成深绿色，保留人物和构图。' : '描述主体、构图、光线和风格。';
  updateBoard();
}));

source.addEventListener('change', () => {
  if (sourceUrl) URL.revokeObjectURL(sourceUrl);
  const file = source.files?.[0];
  sourceUrl = file ? URL.createObjectURL(file) : '';
  sourcePreview.hidden = !file;
  if (file) sourcePreview.src = sourceUrl;
});

const positions = [['x', '左'], ['y', '上'], ['w', '宽'], ['h', '高']] as const;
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
  remove.addEventListener('click', () => { field.remove(); updateBoard(); });
  field.append(grid, remove);
  layout.append(field);
  updateBoard();
  text.focus();
}

function boxes(): Box[] {
  return Array.from(layout.querySelectorAll<HTMLFieldSetElement>('.layout-box')).map(field => {
    const value = (key: string) => field.querySelector<HTMLInputElement>(`[data-key="${key}"]`)?.value;
    return {
      kind: field.dataset.kind as Box['kind'], text: value('text') || '', caption: value('caption'),
      x: Number(value('x')), y: Number(value('y')), w: Number(value('w')), h: Number(value('h')),
    };
  });
}

function updateBoard() {
  const sizes: Record<string, [number, number]> = { square: [1024, 1024], portrait: [768, 1344], landscape: [1344, 768] };
  const [width, height] = sizes[ratio.value];
  board.setAttribute('viewBox', `0 0 ${width} ${height}`);
  board.replaceChildren(...boxes().map((box, i) => {
    const group = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    group.classList.add('layout-mark', box.kind);
    const rect = document.createElementNS(group.namespaceURI, 'rect');
    for (const [attr, value] of Object.entries({ x: box.x * width / 100, y: box.y * height / 100, width: box.w * width / 100, height: box.h * height / 100 })) {
      rect.setAttribute(attr, String(value));
    }
    const label = document.createElementNS(group.namespaceURI, 'text');
    label.setAttribute('x', String(box.x * width / 100 + 12));
    label.setAttribute('y', String(box.y * height / 100 + 48));
    label.textContent = box.text.trim().slice(0, 20) || (box.kind === 'text' ? '文字 ' : '物体 ') + (i + 1);
    group.append(rect, label);
    return group;
  }));
}

document.querySelectorAll<HTMLButtonElement>('[data-add-box]').forEach(button =>
  button.addEventListener('click', () => addBox(button.dataset.addBox as Box['kind'])));
layout.addEventListener('input', updateBoard);
ratio.addEventListener('change', updateBoard);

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
    const progress = new Channel<string>();
    progress.onmessage = stage => message(status, stage);
    preview = await invoke<Preview>('generate_image', {
      data: { mode, prompt: prompt.value, ratio: ratio.value, boxes: boxes(), source: mode === 'edit' && file ? await encodeImage(file) : undefined },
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
