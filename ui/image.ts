import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { runBatch } from './batch';
import { drawGrid, gridCrops, prepareAsset, previewAsset, type LoopAxis } from './project_asset';
import { alignment, lockedSizes, maxArea, maxSide, megapixel, minArea } from './image-size';
import { imageDragType, resultLibrary, showLibrary, type LibraryItem } from './library';
import { encodeImage } from './image-source';

function el<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

type GenerationMode = 'text' | 'layout';
type SourceMode = 'pixelate' | 'upscale';
type Mode = GenerationMode | SourceMode | 'edit';
const isSourceMode = (value: Mode): value is SourceMode => value === 'pixelate' || value === 'upscale';
type Bounds = { x: number; y: number; w: number; h: number };
type Region = Bounds & { text: string; subject?: string };
type Box = Region & { kind: 'text' | 'object'; caption?: string };
type Preview = LibraryItem & { width: number; height: number; pixelated?: boolean; upscale?: number; background_removed?: boolean; model?: string };
type ImagePrompts = { positive: string; negative: string; mode: GenerationMode | 'edit';
  recipe?: { width?: number; height?: number; steps?: number; seed?: number; slg?: boolean; enhance?: boolean;
    boxes?: Box[]; regions?: Region[] } };
type ImageSource = { input: File | Preview; url: string; title: string };

const workspace = document.querySelectorAll<HTMLButtonElement>('[data-workspace]');
const modes = document.querySelectorAll<HTMLButtonElement>('[data-mode]');
const form = el<HTMLFormElement>('image-form');
const prompt = el<HTMLTextAreaElement>('image-prompt');
const enhance = el<HTMLInputElement>('enhance-prompt');
const negative = el<HTMLTextAreaElement>('image-negative');
const steps = el<HTMLInputElement>('image-steps');
const count = el<HTMLInputElement>('image-count');
const slg = el<HTMLInputElement>('image-slg');
const seed = el<HTMLInputElement>('image-seed');
const source = el<HTMLInputElement>('image-source');
const pickSource = el<HTMLButtonElement>('pick-source');
const useCurrentSource = el<HTMLButtonElement>('use-current-source');
const runButton = el<HTMLButtonElement>('image-run');
const resultTools = el<HTMLDetailsElement>('image-result-tools');
const sourceList = el<HTMLUListElement>('source-list');
const editFiles = el<HTMLInputElement>('edit-source');
const editList = el<HTMLOListElement>('edit-source-list');
const editPrompt = el<HTMLTextAreaElement>('edit-prompt');
const editSteps = el<HTMLInputElement>('edit-steps');
const editSeed = el<HTMLInputElement>('edit-seed');
const editOptions = el<HTMLFieldSetElement>('image-edit-options');
const usePreviewEdit = el<HTMLButtonElement>('use-preview-edit');
const editFromResult = el<HTMLButtonElement>('edit-from-result');
const editImages: ImageSource[] = [];
const ratio = el<HTMLSelectElement>('image-ratio');
const customRatio = ratio.options[ratio.options.length - 1];
const width = el<HTMLInputElement>('image-width');
const height = el<HTMLInputElement>('image-height');
const editor = el<HTMLFieldSetElement>('layout-editor');
const layout = el('layout-items');
const boxSelection = el<HTMLSelectElement>('layout-selection');
const board = el('layout-board');
const underlay = el<HTMLButtonElement>('layout-underlay');
const boardImage = document.createElement('img');
boardImage.className = 'layout-underlay';
boardImage.alt = '';
const addTextBox = editor.querySelector<HTMLButtonElement>('[data-add-box="text"]')!;
const addObjectBox = editor.querySelector<HTMLButtonElement>('[data-add-box="object"]')!;
const savedBoxes: Record<'layout' | 'edit', Box[]> = { layout: [], edit: [] };
let editBoardSource: string | undefined;
const status = el('image-status');
const cancelButton = el<HTMLButtonElement>('image-cancel');
const output = el<HTMLImageElement>('image-output');
const viewer = el<HTMLDialogElement>('image-viewer');
const viewerContent = el('viewer-content');
const viewerStage = el('viewer-stage');
const fitButton = el<HTMLButtonElement>('viewer-fit');
const actualButton = el<HTMLButtonElement>('viewer-actual');
const zoomSlider = el<HTMLInputElement>('viewer-zoom');
const zoomLabel = el<HTMLOutputElement>('viewer-percent');
const imageWorkbench = el('image-workbench');
const paneButtons = document.querySelectorAll<HTMLButtonElement>('[data-image-pane]');
const prevButton = el<HTMLButtonElement>('viewer-prev');
const nextButton = el<HTMLButtonElement>('viewer-next');
const openViewerButton = el<HTMLButtonElement>('open-viewer');
const tileButton = el<HTMLButtonElement>('tile-preview');
const reusePromptsButton = el<HTMLButtonElement>('reuse-prompts');
const reuseRecipeButton = el<HTMLButtonElement>('reuse-recipe');
const exportButton = el<HTMLButtonElement>('image-export');
const pixelButton = el<HTMLButtonElement>('pixel-from-result');
const upscaleButton = el<HTMLButtonElement>('upscale-from-result');
const clarity = el<HTMLInputElement>('pixel-clarity');
const restoreSize = el<HTMLInputElement>('pixel-restore-size');
const upscaleFactor = el<HTMLSelectElement>('upscale-factor');
const upscaleCreativity = el<HTMLInputElement>('upscale-creativity');
const upscaleKey = el<HTMLInputElement>('upscale-key');
const upscaleTolerance = el<HTMLInputElement>('upscale-tolerance');
const exportDialog = el<HTMLDialogElement>('image-export-dialog');
const name = el<HTMLInputElement>('png-name');
const folder = el<HTMLInputElement>('png-folder');
const showFolder = el<HTMLButtonElement>('show-png-folder');
let exportedPath = '';
folder.value = localStorage.getItem('png-export-folder') ?? '';
let mode: Mode = 'text';
let busy = false;
let fitted = true;
let scale = 1;
let tilePreview = false;
let sizeChoices: [number, number][][] = [[], []];
let readingPrompts = false;
let preview: Preview | undefined;
let sourceImage: ImageSource | undefined;
const resultActions = [exportButton, pixelButton, upscaleButton, editFromResult];

function readSettings() {
  return { prompt: prompt.value, negative: negative.value, enhance: enhance.checked, steps: steps.value, count: count.value, slg: slg.checked,
    ratio: ratio.value, width: width.value, height: height.value, seed: seed.value };
}

const settings = {
  text: readSettings(),
  layout: readSettings(),
};

function message(target: HTMLElement, text: string, error = false) {
  target.textContent = text;
  target.classList.toggle('error', error);
}

workspace.forEach(button => button.addEventListener('click', () => {
  const next = button.dataset.workspace;
  for (const pane of ['sound', 'image']) el(pane + '-workspace').hidden = pane !== next;
  const image = next !== 'sound';
  if (el('image-library').hidden === image) showLibrary(image);
  workspace.forEach(item => item.setAttribute('aria-pressed', String(item === button)));
  localStorage.setItem('studio-workspace', image ? 'image' : 'sound');
}));
if (localStorage.getItem('studio-workspace') === 'image') {
  document.querySelector<HTMLButtonElement>('[data-workspace="image"]')!.click();
}

modes.forEach(button => button.addEventListener('click', () => {
  if (busy) return;
  const next = button.dataset.mode as Mode;
  if (next === mode) return;
  if (mode === 'text' || mode === 'layout') settings[mode] = readSettings();
  if (mode === 'edit' || mode === 'layout') savedBoxes[mode] = boxes();
  mode = next;
  modes.forEach(item => item.setAttribute('aria-pressed', String(item === button)));
  const generation = el<HTMLFieldSetElement>('image-generation-settings');
  generation.hidden = generation.disabled = isSourceMode(next) || next === 'edit';
  editOptions.hidden = editOptions.disabled = next !== 'edit';
  el('pixel-options').hidden = next !== 'pixelate';
  const upscale = el<HTMLFieldSetElement>('upscale-options');
  upscale.hidden = upscale.disabled = next !== 'upscale';
  el('image-source-field').hidden = !isSourceMode(next);
  runButton.textContent = next === 'edit' ? '开始编辑'
    : next === 'upscale' ? '开始放大' : next === 'pixelate' ? '开始像素化' : '生成图像';
  message(status, '');
  selectPane('settings');
  refreshSource();
  if (next === 'edit') editPrompt.after(editor);
  else el('image-advanced').before(editor);
  editor.toggleAttribute('data-edit', next === 'edit');
  editor.hidden = editor.disabled = next !== 'layout' && (next !== 'edit' || !editImages.length);
  el('layout-title').textContent = next === 'edit' ? '版式编辑' : '版式框';
  addTextBox.hidden = underlay.hidden = next === 'edit';
  addObjectBox.textContent = next === 'edit' ? '+ 编辑区域' : '+ 物体框';
  el('layout-hint').textContent = next === 'edit'
    ? '拖动框圈出要改的对象，拖右下角缩放。填写每个框的改动，让模型结合整张原图编辑。'
    : '拖动框移动，拖动右下角缩放。底图只用于对照。';
  if (next === 'edit' || next === 'layout') restoreBoxes(savedBoxes[next]);
  if (isSourceMode(next) || next === 'edit') return;
  const values = settings[next];
  prompt.value = values.prompt;
  negative.value = values.negative;
  enhance.checked = values.enhance;
  steps.value = values.steps;
  count.value = values.count;
  slg.checked = values.slg;
  ratio.value = values.ratio;
  width.value = values.width;
  height.value = values.height;
  seed.value = values.seed;
  syncSizeControls();
  updateCanvasSize();
}));

pickSource.addEventListener('click', () => source.click());
useCurrentSource.addEventListener('click', () => {
  if (preview) setSource(preview);
});
source.addEventListener('change', () => {
  const file = source.files?.[0];
  if (file && isSourceMode(mode)) setSource(file);
  source.value = '';
});

function setSource(input?: File | Preview) {
  if (input instanceof File && input.size > 20 * 1024 * 1024) {
    message(status, '单张本地图像不能超过 20 MB。', true);
    return;
  }
  if (sourceImage?.input instanceof File) URL.revokeObjectURL(sourceImage.url);
  sourceImage = input instanceof File
    ? { input, url: URL.createObjectURL(input), title: input.name }
    : input && { input, url: convertFileSrc(input.path), title: input.title };
  message(status, '');
  refreshSource();
}

function syncSourceActions() {
  runButton.disabled = busy || (isSourceMode(mode) && !sourceImage) || (mode === 'edit' && !editImages.length);
  useCurrentSource.disabled = busy || !preview || sourceImage?.input === preview;
  usePreviewEdit.disabled = busy || !preview || editImages.length >= 4;
}

function addEditImage(input: File | Preview, first = false) {
  if (editImages.length >= 4 && !first) {
    message(status, '最多使用四张图像。', true);
    return;
  }
  if (input instanceof File && input.size > 20 * 1024 * 1024) {
    message(status, '单张本地图像不能超过 20 MB。', true);
    return;
  }
  const image = input instanceof File
    ? { input, url: URL.createObjectURL(input), title: input.name }
    : { input, url: convertFileSrc(input.path), title: input.title };
  if (first) {
    const old = editImages[0];
    if (old?.input instanceof File) URL.revokeObjectURL(old.url);
    editImages[0] = image;
  } else {
    editImages.push(image);
  }
  message(status, '');
  renderEditImages();
}

function renderEditImages() {
  editList.replaceChildren();
  for (const [index, item] of editImages.entries()) {
    const row = document.createElement('li');
    row.className = 'source-item';
    const thumb = document.createElement('img');
    thumb.src = item.url;
    thumb.alt = '';
    const caption = document.createElement('span');
    caption.textContent = `${index ? '参考图 ' + index : '原图'} · ${item.title}`;
    caption.title = caption.textContent;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.ariaLabel = '移除 ' + caption.textContent;
    remove.addEventListener('click', () => {
      if (item.input instanceof File) URL.revokeObjectURL(item.url);
      editImages.splice(index, 1);
      renderEditImages();
      el('choose-edit-images').focus();
    });
    row.append(thumb, caption, remove);
    editList.append(row);
  }
  const next = editImages[0]?.url;
  if (editBoardSource && editBoardSource !== next) {
    savedBoxes.edit = [];
    if (mode === 'edit') restoreBoxes([]);
  }
  editBoardSource = next;
  if (mode === 'edit') {
    editor.hidden = editor.disabled = !next;
    updateBoard();
  }
  syncSourceActions();
}

el('choose-edit-images').addEventListener('click', () => editFiles.click());
editFiles.addEventListener('change', () => {
  for (const file of Array.from(editFiles.files ?? [])) addEditImage(file);
  editFiles.value = '';
});
usePreviewEdit.addEventListener('click', () => {
  if (preview) addEditImage(preview);
});
editFromResult.addEventListener('click', () => {
  if (!preview || busy) return;
  Array.from(modes).find(button => button.dataset.mode === 'edit')?.click();
  addEditImage(preview, true);
  resultTools.open = false;
  selectPane('settings');
});

function refreshSource() {
  const item = sourceImage;
  pickSource.textContent = item ? '更换图片' : '添加本地图像';
  syncSourceActions();
  sourceList.replaceChildren();
  if (!item) return;
  const row = document.createElement('li');
  row.className = 'source-item';
  const thumb = document.createElement('img');
  thumb.alt = '';
  thumb.draggable = false;
  thumb.src = item.url;
  const caption = document.createElement('span');
  caption.textContent = caption.title = item.title;
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = '×';
  remove.title = remove.ariaLabel = '移除原图';
  remove.addEventListener('click', () => {
    setSource();
    pickSource.focus();
  });
  row.append(thumb, caption, remove);
  sourceList.append(row);
}

function lockedRatio() {
  return ratio.value.split(':').map(Number);
}

function fitSize(axis: number, size: number) {
  return sizeChoices[axis].reduce((best, next) =>
    Math.abs(next[axis] - size) < Math.abs(best[axis] - size) ? next : best);
}

function syncSizeControls() {
  const custom = ratio.value === 'custom';
  const exact = !custom;
  const parts = custom ? [1, 1] : lockedRatio();
  sizeChoices = [0, 1].map(axis => custom ? [] : lockedSizes(parts, axis));
  [width, height].forEach((input, axis) => {
    const sizes = sizeChoices[axis];
    input.min = String(exact ? sizes[0][axis] : alignment);
    input.max = String(exact ? sizes.at(-1)![axis] : maxSide);
    input.step = String(alignment * (exact ? parts[axis] : 1));
  });
}

function applyRatio() {
  syncSizeControls();
  if (ratio.value !== 'custom') {
    const [w, h] = lockedRatio();
    [width.valueAsNumber, height.valueAsNumber] = fitSize(0, Math.sqrt(megapixel * w / h));
  }
  updateCanvasSize();
}

function updateCanvasSize() {
  const w = width.valueAsNumber;
  const h = height.valueAsNumber;
  const area = w * h;
  const range = '0.25–2 M';
  const outOfRange = Number.isFinite(area) && (area < minArea || area > maxArea);
  height.setCustomValidity(outOfRange ? '图像总像素量须在 0.25–2 M 内。' : '');
  const how = ratio.value === 'custom' ? '宽高按 16 px 调整' : '画幅锁定，宽高联动';
  message(el('image-size-hint'), Number.isFinite(area)
    ? `${(area / megapixel).toFixed(2)} M · ${outOfRange ? `超出 ${range} 范围` : `${how} · ${range}`}`
    : `${how} · ${range}`, outOfRange);
  if (!width.validity.valid || !height.validity.valid) return;
  let a = w, b = h;
  while (b) [a, b] = [b, a % b];
  customRatio.textContent = `自定义 · ${w / a}:${h / a}`;
  sizeBoard(w, h);
}

function sizeBoard(w: number, h: number) {
  board.style.aspectRatio = `${w} / ${h}`;
  board.style.maxWidth = `${288 * w / h}px`;
}

boardImage.addEventListener('load', () => {
  if (mode === 'edit') sizeBoard(boardImage.naturalWidth, boardImage.naturalHeight);
});

ratio.addEventListener('change', applyRatio);
[width, height].forEach((input, axis, dimensions) => {
  function resize(commit: boolean) {
    const value = input.valueAsNumber;
    if (ratio.value !== 'custom' && Number.isFinite(value)) {
      const size = fitSize(axis, value);
      dimensions[1 - axis].valueAsNumber = size[1 - axis];
      if (commit) input.valueAsNumber = size[axis];
      else if (value !== size[axis]) {
        updateCanvasSize();
        message(el('image-size-hint'), `将对齐到 ${size[0]} × ${size[1]} · ${(size[0] * size[1] / megapixel).toFixed(2)} M`);
        return;
      }
    }
    updateCanvasSize();
  }
  input.addEventListener('input', () => resize(false));
  input.addEventListener('change', () => resize(true));
});

const positions = [['x', '左'], ['y', '上'], ['w', '宽'], ['h', '高']] as const;
let activeBox: HTMLFieldSetElement | undefined;

function addBox(kind: Box['kind'], saved?: Box) {
  const field = document.createElement('fieldset');
  field.dataset.kind = kind;
  field.className = 'layout-box';
  const title = document.createElement('legend');
  title.textContent = kind === 'text' ? '文字框' : '物体框';
  const text = document.createElement('input');
  text.dataset.key = 'text';
  text.placeholder = mode === 'edit' ? '例如：把灯罩玻璃改成琥珀色'
    : kind === 'text' ? '填写要显示的文字' : '描述框内物体';
  text.setAttribute('aria-label', text.placeholder);
  field.append(title);
  if (mode === 'edit') {
    const subject = document.createElement('input');
    subject.dataset.key = 'subject';
    subject.placeholder = '框内对象（可选），如铜挂灯';
    subject.ariaLabel = subject.placeholder;
    subject.value = saved?.subject ?? '';
    field.append(subject);
  }
  field.append(text);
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
    input.value = mode === 'edit' ? '25'
      : key === 'x' ? '10' : key === 'y' ? (kind === 'text' ? '10' : '35') : key === 'w' ? '80' : (kind === 'text' ? '20' : '55');
    item.append(input);
    grid.append(item);
  });
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = '删除';
  remove.addEventListener('click', () => {
    activeBox = (field.nextElementSibling ?? field.previousElementSibling) as HTMLFieldSetElement | null ?? undefined;
    field.remove();
    updateBoard();
    if (activeBox) boxField(activeBox, 'text').focus();
    else (mode === 'edit' ? addObjectBox : addTextBox).focus();
  });
  field.append(grid, remove);
  if (saved) {
    text.value = saved.text;
    for (const [key] of positions) boxField(field, key).value = String(saved[key]);
    if (kind === 'text') boxField(field, 'caption').value = saved.caption ?? '';
  }
  layout.append(field);
  activeBox = field;
  if (saved) return;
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
    subject: boxField(field, 'subject')?.value,
  }));
}

function restoreBoxes(saved: Box[]) {
  activeBox = undefined;
  layout.replaceChildren();
  for (const box of saved) addBox(box.kind, box);
  updateBoard();
}

function placeBox(mark: HTMLElement, { x, y, w, h }: Bounds) {
  mark.style.left = x + '%';
  mark.style.top = y + '%';
  mark.style.width = w + '%';
  mark.style.height = h + '%';
}

function selectBox(field: HTMLFieldSetElement) {
  activeBox = field;
  Array.from(layout.children, (item, index) => {
    const panel = item as HTMLFieldSetElement;
    const selected = panel === field;
    panel.hidden = panel.disabled = !selected;
    board.querySelector<HTMLElement>(`.layout-mark[data-index="${index}"]`)?.classList.toggle('selected', selected);
    if (selected) boxSelection.selectedIndex = index;
  });
}

function updateBoard() {
  const options: HTMLOptionElement[] = [];
  board.replaceChildren(...boxes().map((box, index) => {
    const title = `${index + 1} · ${mode === 'edit' ? '编辑区域' : box.kind === 'text' ? '文字框' : '物体框'}`;
    const field = layout.children[index];
    field.querySelector('legend')!.textContent = title;
    const description = box.text.trim();
    options.push(new Option(description ? `${title} · ${description}` : title, String(index)));
    const mark = document.createElement('div');
    mark.classList.add('layout-mark', box.kind);
    mark.dataset.index = String(index);
    const label = document.createElement('span');
    label.textContent = box.text.trim() || title;
    const handle = document.createElement('i');
    handle.className = 'box-handle';
    mark.append(label, handle);
    placeBox(mark, box);
    return mark;
  }));
  boxSelection.replaceChildren(...options);
  boxSelection.hidden = options.length < 2;
  if (activeBox) selectBox(activeBox);
  const url = mode === 'edit' ? editImages[0]?.url
    : preview && underlay.getAttribute('aria-pressed') === 'true' ? convertFileSrc(preview.path) : undefined;
  if (url) {
    if (boardImage.getAttribute('src') !== url) boardImage.src = url;
    if (mode === 'edit' && boardImage.naturalWidth) sizeBoard(boardImage.naturalWidth, boardImage.naturalHeight);
    board.prepend(boardImage);
  }
  if (mode === 'edit') {
    editPrompt.required = !options.length;
    el('edit-prompt-optional').hidden = editPrompt.required;
  }
}

underlay.addEventListener('click', () => {
  underlay.setAttribute('aria-pressed', String(underlay.getAttribute('aria-pressed') !== 'true'));
  updateBoard();
});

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
boxSelection.addEventListener('change', () => {
  const field = layout.children[boxSelection.selectedIndex] as HTMLFieldSetElement | undefined;
  if (field) selectBox(field);
});
syncSizeControls();
updateCanvasSize();
refreshSource();
underlay.disabled = true;

function showPreview(item: Preview | undefined) {
  preview = item;
  resultTools.hidden = !item;
  el('image-preview-actions').hidden = !item;
  syncSourceActions();
  underlay.disabled = !item || busy;
  updateBoard();
  syncReuseButton();
  if (!item) {
    output.removeAttribute('src');
    output.hidden = true;
    el('image-empty').hidden = false;
    el('image-size').textContent = '';
    openViewerButton.disabled = true;
    tileButton.disabled = true;
    resultActions.forEach(button => { button.disabled = true; });
    if (viewer.open) viewer.close();
    message(el('image-result-status'), '');
    return;
  }
  output.crossOrigin = 'anonymous';
  output.src = convertFileSrc(item.path);
  output.classList.toggle('pixelated', Boolean(item.pixelated));
  output.hidden = false;
  el('image-empty').hidden = true;
  el('image-size').textContent = `${item.width} × ${item.height}${item.model === 'flux3' ? ' · FLUX.3' : ''}`;
  openViewerButton.disabled = false;
  tileButton.disabled = false;
  name.value = (item.upscale ? 'upscale-' : item.pixelated ? 'pixel-' : 'image-') + Date.now();
  resultActions.forEach(button => { button.disabled = busy; });
  message(el('image-result-status'), '');
  if (viewer.open) updateViewer(item);
}

function selectPane(pane: string) {
  imageWorkbench.dataset.pane = pane;
  paneButtons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.imagePane === pane)));
}

paneButtons.forEach(button => button.addEventListener('click', () => selectPane(button.dataset.imagePane!)));
el('image-library').addEventListener('click', event => {
  if (!(event.target as HTMLElement).closest('[data-result]')) return;
  if (isSourceMode(mode) && !busy && imageWorkbench.dataset.pane === 'settings' && preview) {
    setSource(preview);
    return;
  }
  selectPane('preview');
});

function setZoom(next: number | 'fit', anchorX = viewerStage.clientWidth / 2, anchorY = viewerStage.clientHeight / 2) {
  if (!preview || !viewer.open) return;
  const repeats = tilePreview ? 2 : 1;
  const width = preview.width * repeats;
  const height = preview.height * repeats;
  const before = viewerContent.getBoundingClientRect();
  const stage = viewerStage.getBoundingClientRect();
  const x = before.width ? (stage.left + anchorX - before.left) / before.width : 0.5;
  const y = before.height ? (stage.top + anchorY - before.top) / before.height : 0.5;
  fitted = next === 'fit';
  viewerStage.classList.toggle('fitted', fitted);
  scale = next === 'fit'
    ? Math.min(8, viewerStage.clientWidth / width, viewerStage.clientHeight / height)
    : Math.max(0.01, Math.min(8, next));
  viewerContent.style.width = `${width * scale}px`;
  viewerContent.style.height = `${height * scale}px`;
  zoomSlider.valueAsNumber = Math.round(scale * 100);
  zoomLabel.value = `${(scale * 100).toFixed(scale < 0.1 ? 1 : 0)}%`;
  fitButton.setAttribute('aria-pressed', String(fitted));
  const resized = viewerContent.getBoundingClientRect();
  viewerStage.scrollBy(resized.left - stage.left + x * resized.width - anchorX,
    resized.top - stage.top + y * resized.height - anchorY);
  viewerStage.classList.toggle('pannable', viewerStage.scrollWidth > viewerStage.clientWidth || viewerStage.scrollHeight > viewerStage.clientHeight);
}

function updateViewer(item: Preview) {
  const url = convertFileSrc(item.path);
  const images = Array.from({ length: tilePreview ? 4 : 1 }, (_, i) => {
    const img = document.createElement('img');
    img.src = url;
    img.alt = i === 0 ? item.title : '';
    img.draggable = false;
    img.classList.toggle('pixelated', Boolean(item.pixelated));
    return img;
  });
  viewerContent.replaceChildren(...images);
  el('viewer-title').textContent = tilePreview ? '循环拼接预览' : item.title;
  el('viewer-size').textContent = tilePreview
    ? '2 × 2 平铺 · 滚轮缩放 · 拖动查看'
    : `${item.width} × ${item.height}`;
  prevButton.disabled = !library.hasNeighbor(-1);
  nextButton.disabled = !library.hasNeighbor(1);
  setZoom(fitted ? 'fit' : scale);
}

function openViewer(tiled = false) {
  if (!preview || viewer.open) return;
  fitted = true;
  tilePreview = tiled;
  viewerContent.classList.toggle('tiled', tiled);
  viewer.showModal();
  updateViewer(preview);
}

const library = resultLibrary('png', el('image-library'), (item: Preview) =>
  `${item.width} × ${item.height}${item.upscale ? ` · ${item.upscale}× 放大` : item.pixelated ? ' · 4× 像素化' : item.model === 'flux3' ? ' · FLUX.3' : ''}${item.background_removed ? ' · 已去底' : ''}`, showPreview,
  error => message(el('image-result-status'), error, true), item => {
    if (sourceImage && !(sourceImage.input instanceof File) && sourceImage.input.id === item.id) setSource();
    for (let index = editImages.length - 1; index >= 0; index--) {
      const input = editImages[index].input;
      if (!(input instanceof File) && input.id === item.id) editImages.splice(index, 1);
    }
    renderEditImages();
  }, () => !busy, () => openViewer());

const pixelMode = document.querySelector<HTMLButtonElement>('[data-mode="pixelate"]')!;
const upscaleMode = document.querySelector<HTMLButtonElement>('[data-mode="upscale"]')!;

function useResult(item: Preview, next: SourceMode) {
  (next === 'upscale' ? upscaleMode : pixelMode).click();
  setSource(item);
  resultTools.open = false;
  selectPane('settings');
}

function acceptResultDrop(target: HTMLElement, sourceMode: () => SourceMode | 'edit' | undefined) {
  target.addEventListener('dragover', event => {
    if (busy || !sourceMode() || !event.dataTransfer?.types.includes(imageDragType)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    target.classList.add('drop-active');
  });
  target.addEventListener('dragleave', event => {
    if (!(event.relatedTarget instanceof Node) || !target.contains(event.relatedTarget)) {
      target.classList.remove('drop-active');
    }
  });
  target.addEventListener('drop', event => {
    target.classList.remove('drop-active');
    const next = sourceMode();
    if (busy || !next || !event.dataTransfer?.types.includes(imageDragType)) return;
    event.preventDefault();
    const item = library.get(event.dataTransfer.getData(imageDragType));
    if (item) {
      if (next === 'edit') addEditImage(item);
      else useResult(item, next);
    }
  });
  document.addEventListener('dragend', () => target.classList.remove('drop-active'));
}

acceptResultDrop(pixelMode, () => 'pixelate');
acceptResultDrop(upscaleMode, () => 'upscale');
acceptResultDrop(el('image-source-drop'), () => isSourceMode(mode) ? mode : undefined);
acceptResultDrop(el('edit-source-drop'), () => mode === 'edit' ? mode : undefined);

openViewerButton.addEventListener('click', () => openViewer());
tileButton.addEventListener('click', () => openViewer(true));
output.addEventListener('dblclick', () => openViewer());
el('viewer-close').addEventListener('click', () => viewer.close());
prevButton.addEventListener('click', () => library.move(-1));
nextButton.addEventListener('click', () => library.move(1));
fitButton.addEventListener('click', () => setZoom('fit'));
actualButton.addEventListener('click', () => setZoom(1));
zoomSlider.addEventListener('input', () => setZoom(zoomSlider.valueAsNumber / 100));
viewerStage.addEventListener('wheel', event => {
  event.preventDefault();
  const stage = viewerStage.getBoundingClientRect();
  setZoom(scale * (event.deltaY < 0 ? 1.15 : 1 / 1.15), event.clientX - stage.left, event.clientY - stage.top);
}, { passive: false });
new ResizeObserver(() => { if (fitted) setZoom('fit'); }).observe(viewerStage);

let pan: { id: number; x: number; y: number } | undefined;
viewerStage.addEventListener('pointerdown', event => {
  if (event.button !== 0 || !viewerStage.classList.contains('pannable')) return;
  pan = { id: event.pointerId, x: event.clientX + viewerStage.scrollLeft, y: event.clientY + viewerStage.scrollTop };
  viewerStage.setPointerCapture(event.pointerId);
});
viewerStage.addEventListener('pointermove', event => {
  if (pan?.id === event.pointerId) viewerStage.scrollTo(pan.x - event.clientX, pan.y - event.clientY);
});
viewerStage.addEventListener('lostpointercapture', () => { pan = undefined; });
viewer.addEventListener('keydown', event => {
  if (event.target === zoomSlider || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
  event.preventDefault();
  library.move(event.key === 'ArrowLeft' ? -1 : 1);
});

for (const [button, next] of [[pixelButton, 'pixelate'], [upscaleButton, 'upscale']] as const) {
  button.addEventListener('click', () => {
    if (!preview || busy) return;
    useResult(preview, next);
    el('image-run').focus();
  });
}

function syncTolerance() {
  el('upscale-tolerance-field').hidden = !upscaleKey.checked;
  upscaleTolerance.disabled = busy || !upscaleKey.checked;
}
upscaleKey.addEventListener('change', syncTolerance);

function setBusy(value: boolean) {
  busy = value;
  form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement>(
    'input, textarea, select, button',
  ).forEach(control => { control.disabled = value; });
  modes.forEach(button => { button.disabled = value; });
  syncTolerance();
  syncSourceActions();
  underlay.disabled = value || !preview;
  resultActions.forEach(button => { button.disabled = value || !preview; });
  syncReuseButton();
}

function syncReuseButton() {
  reusePromptsButton.disabled = busy || readingPrompts || !preview || Boolean(preview.pixelated || preview.upscale);
  reuseRecipeButton.disabled = reusePromptsButton.disabled;
}

async function reuseImageSettings(full: boolean) {
  const item = preview;
  if (reusePromptsButton.disabled || !item) return;
  readingPrompts = true;
  syncReuseButton();
  try {
    const saved = await invoke<ImagePrompts>('image_prompts', { id: item.id });
    if (busy || preview !== item) return;
    const target = Array.from(modes).find(button => button.dataset.mode === saved.mode);
    target?.click();
    selectPane('settings');
    resultTools.open = false;
    if (saved.mode === 'edit') {
      editPrompt.value = saved.positive;
      if (full) {
        editSteps.value = String(saved.recipe?.steps ?? 16);
        editSeed.value = saved.recipe?.seed == null ? '' : String(saved.recipe.seed);
        restoreBoxes((saved.recipe?.regions ?? []).map(region => ({ ...region, kind: 'object' })));
        message(status, '已恢复编辑设置。请核对原图和参考图。');
      }
      editPrompt.focus();
      return;
    }
    prompt.value = saved.positive;
    negative.value = saved.negative;
    if (full) {
      const recipe = saved.recipe;
      if (recipe?.width && recipe.height) {
        ratio.selectedIndex = ratio.options.length - 1;
        width.value = String(recipe.width);
        height.value = String(recipe.height);
        syncSizeControls();
        updateCanvasSize();
      }
      if (recipe?.steps != null) steps.value = String(recipe.steps);
      if (recipe?.slg != null) slg.checked = recipe.slg;
      enhance.checked = recipe?.enhance === true;
      seed.value = recipe?.seed == null ? '' : String(recipe.seed);
      count.value = '1';
      if (saved.mode === 'layout' && recipe?.boxes) {
        restoreBoxes(recipe.boxes);
      }
      message(status, recipe?.steps != null
        ? '已恢复设置。清空种子可以生成新变体。'
        : '已恢复这张旧图保存的信息。请核对版式框和采样设置。');
    }
    prompt.focus();
  } catch (error) {
    if (preview === item) message(el('image-result-status'), String(error), true);
  } finally {
    readingPrompts = false;
    syncReuseButton();
  }
}

reusePromptsButton.addEventListener('click', () => reuseImageSettings(false));
reuseRecipeButton.addEventListener('click', () => reuseImageSettings(true));

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  if (mode === 'layout' && !layout.childElementCount) {
    message(status, '请先添加一个文字框或物体框。', true);
    editor.querySelector<HTMLButtonElement>('[data-add-box]')?.focus();
    return;
  }
  setBusy(true);
  selectPane('settings');
  message(status, '正在准备…');
  try {
    const processing = isSourceMode(mode);
    let data;
    if (mode === 'edit') {
      if (!editImages.length) throw new Error('请添加原图。');
      const references = await Promise.all(editImages.map(async ({ input }) => input instanceof File
        ? { source: await encodeImage(input) } : { sourceId: input.id }));
      const regions = boxes().map(({ x, y, w, h, text, subject }) => ({ x, y, w, h, text, subject }));
      data = { mode, prompt: editPrompt.value, steps: editSteps.valueAsNumber, references, regions };
    } else if (processing) {
      if (!sourceImage) throw new Error('请选择一张原图。');
      const { input, title } = sourceImage;
      const options = mode === 'upscale'
        ? { scale: Number(upscaleFactor.value), creativity: upscaleCreativity.valueAsNumber,
          remove_background: upscaleKey.checked, tolerance: upscaleKey.checked ? upscaleTolerance.valueAsNumber : undefined,
          title: upscaleFactor.value + '× 放大 · ' + title }
        : { clarity: clarity.checked, restore_size: restoreSize.checked, title: '4× · ' + title };
      data = { mode, ...options,
        ...(input instanceof File ? { source: await encodeImage(input) } : { sourceId: input.id }) };
    } else {
      data = { mode, prompt: prompt.value, negative_prompt: negative.value, slg: slg.checked,
        enhance: enhance.checked, steps: steps.valueAsNumber, width: width.valueAsNumber, height: height.valueAsNumber,
        boxes: mode === 'layout' ? boxes() : undefined };
    }
    const total = processing || mode === 'edit' ? 1 : count.valueAsNumber;
    const activeSeed = mode === 'edit' ? editSeed : seed;
    const complete = await runBatch(total, cancelButton, (text, error) => message(status, text, error),
      (progress, seed) => invoke<Preview>('generate_image', {
        data: processing ? data : { ...data, seed }, progress,
      }), library.add, activeSeed.value === '' ? undefined : activeSeed.valueAsNumber);
    if (complete) {
      if (total > 1) message(el('image-result-status'), status.textContent ?? '');
      selectPane('preview');
      if (!el('image-workspace').hidden && paneButtons[1].offsetParent) {
        paneButtons[1].focus();
        paneButtons[1].scrollIntoView({ block: 'nearest' });
      }
    }
  } catch (error) {
    message(status, String(error), true);
  } finally {
    setBusy(false);
  }
});

const save = el<HTMLButtonElement>('png-save');
showFolder.addEventListener('click', () => {
  invoke('show_export', { path: exportedPath }).catch(error => message(el('image-result-status'), String(error), true));
});
const assetPreset = el<HTMLSelectElement>('png-preset');
const assetProject = el<HTMLInputElement>('png-project');
const loopAxis = el<HTMLSelectElement>('png-loop');
const overlap = el<HTMLInputElement>('png-overlap');
const trim = el<HTMLInputElement>('png-trim');
const gridColumns = el<HTMLInputElement>('png-columns');
const gridRows = el<HTMLInputElement>('png-rows');
const replaceAsset = el<HTMLInputElement>('png-replace');
const assetPreview = el<HTMLCanvasElement>('png-preview');
const cropFields = ['left', 'top', 'right', 'bottom'] as const;
const cropInputs = cropFields.map(key => el<HTMLInputElement>('png-' + key));
assetProject.value = localStorage.getItem('png-project') ?? '';

function renderProjectAsset() {
  const project = assetPreset.value !== 'original';
  const prop = assetPreset.value === 'prop';
  el('png-project-options').hidden = !project;
  el('png-original-options').hidden = project;
  el('png-trim-row').hidden = !prop;
  el('png-grid-row').hidden = !prop;
  el('png-loop-row').hidden = prop;
  el('png-overlap-row').hidden = !loopAxis.value;
  const resultInfo = el('png-preview-info');
  el('png-project-help').textContent = prop
    ? '使用脚底中央为锚点。源图需要已有透明背景。'
    : '使用图片中心为锚点。循环时预览两张相接的效果。';
  if (!project || !output.complete || !output.naturalWidth) return;
  const crop = { left: 0, top: 0, right: 0, bottom: 0 };
  cropFields.forEach((key, index) => { crop[key] = Math.max(0, Math.floor(Number(cropInputs[index].value) || 0)); });
  const axis = (prop ? '' : loopAxis.value) as LoopAxis;
  try {
    const columns = prop ? Math.min(8, Math.max(1, Math.floor(Number(gridColumns.value) || 1))) : 1;
    const rows = prop ? Math.min(8, Math.max(1, Math.floor(Number(gridRows.value) || 1))) : 1;
    const multiple = columns * rows > 1;
    const cells = gridCrops(output, crop, columns, rows);
    const image = prepareAsset(output, crop, prop && !multiple && trim.checked, axis, Number(overlap.value) || 1);
    previewAsset(assetPreview, image, axis, prop && !multiple);
    if (multiple) drawGrid(assetPreview, columns, rows);
    resultInfo.textContent = multiple ? columns + ' 列 × ' + rows + ' 行 · 按行编号导出' :
      image.width + ' × ' + image.height + (axis ? ' · 亮线标出拼缝' : prop ? ' · 亮线标出脚底锚点' : '');
    return { image, axis, crop, cells };
  } catch (error) {
    assetPreview.width = assetPreview.height = 1;
    resultInfo.textContent = String(error);
  }
}
el('png-export').addEventListener('input', event => {
  if (event.target === assetPreset || event.target === loopAxis || event.target === overlap ||
      event.target === trim || event.target === gridRows || event.target === gridColumns || cropInputs.includes(event.target as HTMLInputElement)) renderProjectAsset();
});
output.addEventListener('load', () => { if (exportDialog.open) renderProjectAsset(); });
exportButton.addEventListener('click', () => {
  message(el('png-error'), '');
  renderProjectAsset();
  exportDialog.showModal();
  name.select();
});
el('png-close').addEventListener('click', () => exportDialog.close());
el<HTMLFormElement>('png-export').addEventListener('submit', async event => {
  event.preventDefault();
  if (save.disabled || !preview) return;
  save.disabled = true;
  try {
    const destination = folder.value.trim();
    let path: string;
    let saved = 1;
    if (assetPreset.value === 'original') {
      path = await invoke<string>('export', { kind: 'png', id: preview.id, name: name.value, folder: destination || null });
      localStorage.setItem('png-export-folder', destination);
    } else {
      const asset = renderProjectAsset();
      if (!asset) throw new Error('请先确认裁切预览。');
      const common = {
        project: assetProject.value.trim(), replace: replaceAsset.checked, preset: assetPreset.value,
        sourceId: preview.id, axis: asset.axis, overlap: Number(overlap.value) || 1,
      };
      const multiple = asset.cells.length > 1;
      saved = 0;
      path = '';
      for (const [index, crop] of asset.cells.entries()) {
        let image = asset.image;
        if (multiple) {
          try {
            image = prepareAsset(output, crop, trim.checked, '', 1);
          } catch (error) {
            if (String(error).includes('没有可见像素')) continue;
            throw error;
          }
        }
        const file = multiple ? name.value.trim().replace(/\.png$/i, '') + '-' + String(index + 1).padStart(2, '0') : name.value;
        try {
          path = await invoke<string>('export_project_asset', {
            req: { ...common, name: file, image: image.toDataURL('image/png').split(',')[1], crop },
          });
          saved++;
        } catch (error) {
          throw new Error(saved ? '已导出 ' + saved + ' 张。第 ' + (index + 1) + ' 张失败：' + String(error) : String(error));
        }
      }
      if (!saved) throw new Error('素材网格里没有可见像素。');
      localStorage.setItem('png-project', common.project);
    }
    exportedPath = path;
    showFolder.hidden = false;
    exportDialog.close();
    message(el('image-result-status'), saved > 1 ? '已导出 ' + saved + ' 张素材。可打开导出文件夹查看。' : '已保存到 ' + path);
  } catch (error) {
    message(el('png-error'), String(error), true);
  } finally {
    save.disabled = false;
  }
});
