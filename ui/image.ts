import { Channel, convertFileSrc, invoke } from '@tauri-apps/api/core';
import { alignment, lockedSizes, maxArea, maxSide, megapixel, minArea } from './image-size';
import { imageDragType, resultLibrary, showLibrary, type LibraryItem } from './library';

function el<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

type Mode = 'text' | 'layout' | 'edit' | 'pixelate';
type InputMode = 'edit' | 'pixelate';
type Bounds = { x: number; y: number; w: number; h: number };
type Box = Bounds & { kind: 'text' | 'object'; text: string; caption?: string };
type Preview = LibraryItem & { width: number; height: number; pixelated?: boolean };
type ImagePrompts = { positive: string; negative: string; mode: Exclude<Mode, 'pixelate'> };
type ImageSource = { input: File | Preview; url: string; title: string; dimensions?: [number, number] };
const maxReferences = 4;

const workspace = document.querySelectorAll<HTMLButtonElement>('[data-workspace]');
const modes = document.querySelectorAll<HTMLButtonElement>('[data-mode]');
const form = el<HTMLFormElement>('image-form');
const prompt = el<HTMLTextAreaElement>('image-prompt');
const enhance = el<HTMLInputElement>('enhance-prompt');
const negative = el<HTMLTextAreaElement>('image-negative');
const steps = el<HTMLInputElement>('image-steps');
const slg = el<HTMLInputElement>('image-slg');
const source = el<HTMLInputElement>('image-source');
const pickSource = el<HTMLButtonElement>('pick-source');
const sourceList = el<HTMLUListElement>('source-list');
const ratio = el<HTMLSelectElement>('image-ratio');
const sourceRatio = ratio.options[0];
const customRatio = ratio.options[ratio.options.length - 1];
const width = el<HTMLInputElement>('image-width');
const height = el<HTMLInputElement>('image-height');
const editor = el<HTMLFieldSetElement>('layout-editor');
const layout = el('layout-items');
const boxSelection = el<HTMLSelectElement>('layout-selection');
const board = el('layout-board');
const status = el('image-status');
const cancelButton = el<HTMLButtonElement>('image-cancel');
let cancelling = false;
const output = el<HTMLImageElement>('image-output');
const viewer = el<HTMLDialogElement>('image-viewer');
const viewerImage = el<HTMLImageElement>('viewer-image');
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
const reusePromptsButton = el<HTMLButtonElement>('reuse-prompts');
const exportButton = el<HTMLButtonElement>('image-export');
const editButton = el<HTMLButtonElement>('edit-from-result');
const pixelButton = el<HTMLButtonElement>('pixel-from-result');
const clarity = el<HTMLInputElement>('pixel-clarity');
const restoreSize = el<HTMLInputElement>('pixel-restore-size');
const exportDialog = el<HTMLDialogElement>('image-export-dialog');
const name = el<HTMLInputElement>('png-name');
let mode: Mode = 'text';
let busy = false;
let fitted = true;
let scale = 1;
let sizeChoices: [number, number][][] = [[], []];
let readingPrompts = false;
let preview: Preview | undefined;
const sources: Record<InputMode, ImageSource[]> = { edit: [], pixelate: [] };
const resultActions = [exportButton, editButton, pixelButton];

function readSettings() {
  return { prompt: prompt.value, negative: negative.value, enhance: enhance.checked, steps: steps.value, slg: slg.checked,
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
  showLibrary(image);
  workspace.forEach(item => item.setAttribute('aria-pressed', String(item === button)));
}));

modes.forEach(button => button.addEventListener('click', () => {
  if (busy) return;
  const next = button.dataset.mode as Mode;
  if (next === mode) return;
  if (mode !== 'pixelate') settings[mode] = readSettings();
  mode = next;
  modes.forEach(item => item.setAttribute('aria-pressed', String(item === button)));
  editor.hidden = editor.disabled = mode !== 'layout';
  const editing = mode === 'edit';
  const pixelating = mode === 'pixelate';
  for (const id of ['image-generation-settings', 'image-sampling']) {
    const fields = el<HTMLFieldSetElement>(id);
    fields.hidden = fields.disabled = pixelating;
  }
  el('pixel-options').hidden = !pixelating;
  el('image-source-field').hidden = !editing && !pixelating;
  el('enhance-prompt-option').hidden = editing;
  el('image-run').textContent = pixelating ? '开始降采样' : '生成图像';
  message(status, '');
  selectPane('settings');
  refreshSource();
  if (pixelating) return;
  const values = settings[next as Exclude<Mode, 'pixelate'>];
  prompt.value = values.prompt;
  negative.value = values.negative;
  enhance.checked = values.enhance;
  steps.value = values.steps;
  slg.checked = values.slg;
  sourceRatio.hidden = sourceRatio.disabled = !editing;
  ratio.value = values.ratio;
  width.value = values.width;
  height.value = values.height;
  el('image-prompt-label').textContent = editing ? '正向提示词（编辑指令）' : '正向提示词';
  prompt.placeholder = editing ? '例如：保留图 1 的人物和构图，参考图 2 的配色。' : '描述主体、构图、光线和风格。';
  if (!values.width) applyRatio();
  else {
    syncSizeControls();
    updateCanvasSize();
  }
}));

pickSource.addEventListener('click', () => source.click());
source.addEventListener('change', () => {
  if (mode === 'edit' || mode === 'pixelate') addSources(mode, Array.from(source.files ?? []));
  source.value = '';
});

function releaseSource(item: ImageSource) {
  if (item.input instanceof File) URL.revokeObjectURL(item.url);
}

function addSources(targetMode: InputMode, inputs: (File | Preview)[]) {
  if (busy || !inputs.length) return;
  const current = sources[targetMode];
  const added = targetMode === 'edit'
    ? inputs.filter(input => input instanceof File || !current.some(item => !(item.input instanceof File) && item.input.id === input.id))
    : inputs.slice(0, 1);
  if (targetMode === 'edit' && current.length + added.length > maxReferences) {
    message(status, `最多添加 ${maxReferences} 张参考图。`, true);
    return;
  }
  if (added.some(input => input instanceof File && input.size > 20 * 1024 * 1024)) {
    message(status, '单张本地图像不能超过 20 MB。', true);
    return;
  }
  const previousFirst = current[0];
  if (targetMode === 'pixelate') current.splice(0).forEach(releaseSource);
  current.push(...added.map(input => input instanceof File
    ? { input, url: URL.createObjectURL(input), title: input.name }
    : { input, url: convertFileSrc(input.path), title: input.title, dimensions: [input.width, input.height] as [number, number] }));
  message(status, '');
  refreshSource();
  if (targetMode === 'edit' && current[0] !== previousFirst && ratio.value === 'source') applyRatio();
}

function refreshSource() {
  if (mode !== 'edit' && mode !== 'pixelate') return;
  const sourceMode = mode;
  const editing = sourceMode === 'edit';
  const current = sources[sourceMode];
  source.multiple = editing;
  el('image-source-label').textContent = editing ? '参考图' : '原图';
  el('source-count').textContent = editing ? `${current.length} / ${maxReferences}` : '';
  pickSource.textContent = !editing && current.length ? '更换图片' : '添加图片';
  el('source-hint').textContent = !editing && current.length ? '拖入左侧成品可替换' : '可拖入左侧成品';
  sourceList.replaceChildren(...current.map((item, index) => {
    const row = document.createElement('li');
    row.className = 'source-item';
    const thumb = document.createElement('img');
    thumb.alt = '';
    thumb.draggable = false;
    if (editing && index === 0 && !item.dimensions) {
      thumb.onload = () => {
        if (item.dimensions) return;
        item.dimensions = [thumb.naturalWidth, thumb.naturalHeight];
        if (mode === 'edit' && ratio.value === 'source' && sources.edit[0] === item) applyRatio();
      };
    }
    thumb.src = item.url;
    const caption = document.createElement('span');
    caption.textContent = editing ? `图 ${index + 1} · ${item.title}` : item.title;
    caption.title = caption.textContent;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = remove.ariaLabel = editing ? `移除图 ${index + 1}` : '移除原图';
    remove.addEventListener('click', () => {
      releaseSource(current.splice(index, 1)[0]);
      refreshSource();
      if (editing && index === 0 && ratio.value === 'source') applyRatio();
      pickSource.focus();
    });
    row.append(thumb, caption, remove);
    return row;
  }));
}

function lockedRatio() {
  if (ratio.value === 'source') {
    const [w, h] = sources.edit[0]?.dimensions ?? [1, 1];
    const limit = maxSide / alignment;
    return [Math.min(w, h * limit), Math.min(h, w * limit)];
  }
  return ratio.value.split(':').map(Number);
}

function fitSize(axis: number, size: number) {
  return sizeChoices[axis].reduce((best, next) =>
    Math.abs(next[axis] - size) < Math.abs(best[axis] - size) ? next : best);
}

function syncSizeControls() {
  const custom = ratio.value === 'custom';
  const exact = !custom && ratio.value !== 'source';
  const parts = custom ? [1, 1] : lockedRatio();
  sizeChoices = [0, 1].map(axis => custom ? [] : lockedSizes(parts, axis, exact));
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
  const how = ratio.value === 'custom' ? '宽高按 16 px 调整'
    : ratio.value === 'source' ? '跟随图 1，宽高对齐 16 px' : '画幅锁定，宽高联动';
  message(el('image-size-hint'), Number.isFinite(area)
    ? `${(area / megapixel).toFixed(2)} M · ${outOfRange ? `超出 ${range} 范围` : `${how} · ${range}`}`
    : `${how} · ${range}`, outOfRange);
  if (!width.validity.valid || !height.validity.valid) return;
  let a = w, b = h;
  while (b) [a, b] = [b, a % b];
  customRatio.textContent = `自定义 · ${w / a}:${h / a}`;
  board.style.aspectRatio = `${w} / ${h}`;
  board.style.maxWidth = `${288 * w / h}px`;
}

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
    activeBox = (field.nextElementSibling ?? field.previousElementSibling) as HTMLFieldSetElement | null ?? undefined;
    field.remove();
    updateBoard();
    if (activeBox) boxField(activeBox, 'text').focus();
    else editor.querySelector<HTMLButtonElement>('[data-add-box]')?.focus();
  });
  field.append(grid, remove);
  layout.append(field);
  activeBox = field;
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
  Array.from(layout.children, (item, index) => {
    const panel = item as HTMLFieldSetElement;
    const selected = panel === field;
    panel.hidden = panel.disabled = !selected;
    board.children[index].classList.toggle('selected', selected);
    if (selected) boxSelection.selectedIndex = index;
  });
}

function updateBoard() {
  const options: HTMLOptionElement[] = [];
  board.replaceChildren(...boxes().map((box, index) => {
    const title = `${index + 1} · ${box.kind === 'text' ? '文字框' : '物体框'}`;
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
boxSelection.addEventListener('change', () => {
  const field = layout.children[boxSelection.selectedIndex] as HTMLFieldSetElement | undefined;
  if (field) selectBox(field);
});
syncSizeControls();
updateCanvasSize();

function encodeImage(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('无法读取参考图。'));
    reader.readAsDataURL(file);
  });
}

function showPreview(item: Preview | undefined) {
  preview = item;
  syncReuseButton();
  if (!item) {
    output.removeAttribute('src');
    output.hidden = true;
    el('image-empty').hidden = false;
    el('image-size').textContent = '';
    openViewerButton.disabled = true;
    resultActions.forEach(button => { button.disabled = true; });
    if (viewer.open) viewer.close();
    message(el('image-result-status'), '');
    return;
  }
  output.src = convertFileSrc(item.path);
  output.classList.toggle('pixelated', Boolean(item.pixelated));
  output.hidden = false;
  el('image-empty').hidden = true;
  el('image-size').textContent = `${item.width} × ${item.height}`;
  openViewerButton.disabled = false;
  name.value = (item.pixelated ? 'pixel-' : 'image-') + Date.now();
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
  if ((event.target as HTMLElement).closest('[data-result]')) selectPane('preview');
});

function setZoom(next: number | 'fit', anchorX = viewerStage.clientWidth / 2, anchorY = viewerStage.clientHeight / 2) {
  if (!preview || !viewer.open) return;
  const { width, height } = preview;
  const before = viewerImage.getBoundingClientRect();
  const stage = viewerStage.getBoundingClientRect();
  const x = before.width ? (stage.left + anchorX - before.left) / before.width : 0.5;
  const y = before.height ? (stage.top + anchorY - before.top) / before.height : 0.5;
  fitted = next === 'fit';
  viewerStage.classList.toggle('fitted', fitted);
  scale = next === 'fit'
    ? Math.min(8, viewerStage.clientWidth / width, viewerStage.clientHeight / height)
    : Math.max(0.01, Math.min(8, next));
  viewerImage.style.width = `${width * scale}px`;
  viewerImage.style.height = `${height * scale}px`;
  zoomSlider.valueAsNumber = Math.round(scale * 100);
  zoomLabel.value = `${(scale * 100).toFixed(scale < 0.1 ? 1 : 0)}%`;
  fitButton.setAttribute('aria-pressed', String(fitted));
  viewerStage.scrollTo(x * width * scale - anchorX, y * height * scale - anchorY);
  viewerStage.classList.toggle('pannable', viewerStage.scrollWidth > viewerStage.clientWidth || viewerStage.scrollHeight > viewerStage.clientHeight);
}

function updateViewer(item: Preview) {
  viewerImage.src = convertFileSrc(item.path);
  viewerImage.classList.toggle('pixelated', Boolean(item.pixelated));
  el('viewer-title').textContent = item.title;
  el('viewer-size').textContent = `${item.width} × ${item.height}`;
  prevButton.disabled = !library.hasNeighbor(-1);
  nextButton.disabled = !library.hasNeighbor(1);
  setZoom(fitted ? 'fit' : scale);
}

function openViewer() {
  if (!preview || viewer.open) return;
  fitted = true;
  viewer.showModal();
  updateViewer(preview);
}

const library = resultLibrary('png', el('image-library'), (item: Preview) =>
  `${item.width} × ${item.height}${item.pixelated ? ' · 4× 像素化' : ''}`, showPreview,
  error => message(el('image-result-status'), error, true), item => {
    for (const sourceMode of ['edit', 'pixelate'] as const) {
      const current = sources[sourceMode];
      const index = current.findIndex(({ input }) => !(input instanceof File) && input.id === item.id);
      if (index < 0) continue;
      current.splice(index, 1);
      if (mode === sourceMode) {
        refreshSource();
        if (mode === 'edit' && index === 0 && ratio.value === 'source') applyRatio();
      } else if (sourceMode === 'edit' && index === 0 && settings.edit.ratio === 'source') {
        settings.edit.width = settings.edit.height = '';
      }
    }
  }, () => !busy, openViewer);

const editMode = document.querySelector<HTMLButtonElement>('[data-mode="edit"]')!;
const pixelMode = document.querySelector<HTMLButtonElement>('[data-mode="pixelate"]')!;

function useResult(targetMode: InputMode, item: Preview) {
  (targetMode === 'edit' ? editMode : pixelMode).click();
  addSources(targetMode, [item]);
  selectPane('settings');
}

function acceptResultDrop(target: HTMLElement, targetMode: () => InputMode | undefined) {
  target.addEventListener('dragover', event => {
    if (busy || !targetMode() || !event.dataTransfer?.types.includes(imageDragType)) return;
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
    const next = targetMode();
    target.classList.remove('drop-active');
    if (busy || !next || !event.dataTransfer?.types.includes(imageDragType)) return;
    event.preventDefault();
    const item = library.get(event.dataTransfer.getData(imageDragType));
    if (item) useResult(next, item);
  });
  document.addEventListener('dragend', () => target.classList.remove('drop-active'));
}

acceptResultDrop(editMode, () => 'edit');
acceptResultDrop(pixelMode, () => 'pixelate');
acceptResultDrop(el('image-source-drop'), () => mode === 'edit' || mode === 'pixelate' ? mode : undefined);

openViewerButton.addEventListener('click', openViewer);
output.addEventListener('dblclick', openViewer);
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

editButton.addEventListener('click', () => {
  if (!preview || busy) return;
  useResult('edit', preview);
  prompt.focus();
});
pixelButton.addEventListener('click', () => {
  if (!preview || busy) return;
  useResult('pixelate', preview);
  el('image-run').focus();
});

function setBusy(value: boolean) {
  busy = value;
  form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement>(
    'input, textarea, select, button',
  ).forEach(control => { control.disabled = value; });
  resultActions.forEach(button => { button.disabled = value || !preview; });
  syncReuseButton();
}

function syncReuseButton() {
  reusePromptsButton.disabled = busy || readingPrompts || !preview || Boolean(preview.pixelated);
}

reusePromptsButton.addEventListener('click', async () => {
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
    prompt.value = saved.positive;
    negative.value = saved.negative;
    prompt.focus();
  } catch (error) {
    if (preview === item) message(el('image-result-status'), String(error), true);
  } finally {
    readingPrompts = false;
    syncReuseButton();
  }
});

cancelButton.addEventListener('click', async () => {
  if (cancelling || cancelButton.disabled) return;
  cancelButton.disabled = true;
  cancelling = true;
  message(status, '正在取消…');
  try {
    await invoke('cancel_image');
  } catch (error) {
    cancelling = false;
    if (busy) {
      message(status, String(error), true);
      cancelButton.disabled = false;
    }
  }
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  setBusy(true);
  cancelling = false;
  cancelButton.hidden = false;
  selectPane('settings');
  message(status, '正在准备…');
  try {
    if (mode === 'edit' && !sources.edit.length) {
      throw new Error('请添加至少一张参考图。');
    }
    const pixel = sources.pixelate[0];
    if (mode === 'pixelate' && !pixel) {
      throw new Error('请选择一张原图。');
    }
    if (mode === 'edit' && ratio.value === 'source' && !sources.edit[0].dimensions) {
      const first = sourceList.querySelector('img')!;
      await first.decode();
      sources.edit[0].dimensions = [first.naturalWidth, first.naturalHeight];
      applyRatio();
    }
    const progress = new Channel<string>();
    progress.onmessage = stage => {
      if (!busy || cancelling) return;
      cancelButton.disabled = false;
      message(status, stage);
    };
    let data;
    if (mode === 'pixelate') {
      const input = pixel.input;
      data = { mode, clarity: clarity.checked, restore_size: restoreSize.checked, title: '4× · ' + pixel.title,
        ...(input instanceof File ? { source: await encodeImage(input) } : { sourceId: input.id }) };
    } else {
      const references = mode === 'edit' ? await Promise.all(sources.edit.map(async ({ input }) =>
        input instanceof File ? { data: await encodeImage(input) } : { id: input.id })) : undefined;
      data = { mode, prompt: prompt.value, negative_prompt: negative.value, slg: slg.checked,
        enhance: (mode === 'text' || mode === 'layout') && enhance.checked,
        steps: steps.valueAsNumber, width: width.valueAsNumber, height: height.valueAsNumber,
        boxes: mode === 'layout' ? boxes() : undefined, references };
    }
    library.add(await invoke<Preview>('generate_image', { data, progress }));
    selectPane('preview');
    message(status, '');
  } catch (error) {
    message(status, cancelling ? '任务已取消。' : String(error), !cancelling);
  } finally {
    setBusy(false);
    cancelButton.hidden = true;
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
  if (save.disabled || !preview) return;
  save.disabled = true;
  try {
    const path = await invoke<string>('export', { kind: 'png', id: preview.id, name: name.value });
    exportDialog.close();
    message(el('image-result-status'), '已保存：' + path.split(/[\\/]/).pop());
  } catch (error) {
    message(el('png-error'), String(error), true);
  } finally {
    save.disabled = false;
  }
});
