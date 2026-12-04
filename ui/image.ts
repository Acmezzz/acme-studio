import { Channel, convertFileSrc, invoke } from '@tauri-apps/api/core';
import { imageDragType, resultLibrary, showLibrary, type LibraryItem } from './library';

function el<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

type Mode = 'text' | 'layout' | 'edit' | 'pixelate';
type InputMode = 'edit' | 'pixelate';
type Bounds = { x: number; y: number; w: number; h: number };
type Box = Bounds & { kind: 'text' | 'object'; text: string; caption?: string };
type Preview = LibraryItem & { width: number; height: number; pixelated?: boolean };
type ImagePrompts = { positive: string; negative: string };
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
const output = el<HTMLImageElement>('image-output');
const viewer = el<HTMLDialogElement>('image-viewer');
const viewerImage = el<HTMLImageElement>('viewer-image');
const viewerStage = el('viewer-stage');
const zoomButton = el<HTMLButtonElement>('viewer-zoom');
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
  if (ratio.value === 'source') return sources.edit[0]?.dimensions ?? [1, 1];
  return ratio.value.split(':').map(Number);
}

function fitSize(axis: number, size: number) {
  const [w, h] = lockedRatio();
  const parts = [w, h];
  if (ratio.value === 'source') {
    const align = (value: number) => Math.min(16384, Math.max(16, Math.round(value / 16) * 16));
    const anchor = align(Math.min(size, 16384 * parts[axis] / parts[1 - axis]));
    return parts.map(part => align(anchor * part / parts[axis]));
  }
  const unit = Math.min(Math.floor(16384 / (16 * Math.max(w, h))), Math.max(1, Math.round(size / (16 * parts[axis]))));
  return [16 * w * unit, 16 * h * unit];
}

function syncSizeControls() {
  const custom = ratio.value === 'custom';
  const sourceSize = ratio.value === 'source';
  const units = custom || sourceSize ? [1, 1] : lockedRatio();
  [width, height].forEach((input, axis) => {
    input.step = input.min = String(16 * units[axis]);
  });
  el('image-size-hint').textContent = custom ? '宽高可独立调整，须为 16 px 的倍数。'
    : sourceSize ? '宽高按图 1 联动，尺寸对齐到 16 px。' : '画幅已锁定，修改宽或高会联动。';
}

function applyRatio() {
  syncSizeControls();
  if (ratio.value !== 'custom') {
    const [w, h] = lockedRatio();
    [width.valueAsNumber, height.valueAsNumber] = fitSize(0, 1024 * Math.sqrt(w / h));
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
[width, height].forEach((input, axis, dimensions) => {
  function resize(commit: boolean) {
    const value = input.valueAsNumber;
    if (ratio.value !== 'custom' && Number.isFinite(value) && value > 0) {
      const size = fitSize(axis, value);
      dimensions[1 - axis].valueAsNumber = size[1 - axis];
      if (commit) input.valueAsNumber = size[axis];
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

function setActualSize(actualSize: boolean) {
  viewerStage.classList.toggle('actual-size', actualSize);
  zoomButton.setAttribute('aria-pressed', String(actualSize));
  zoomButton.textContent = actualSize ? '适合窗口' : '100%';
  viewerStage.scrollTo(0, 0);
}

function updateViewer(item: Preview) {
  viewerImage.src = convertFileSrc(item.path);
  viewerImage.classList.toggle('pixelated', Boolean(item.pixelated));
  el('viewer-title').textContent = item.title;
  el('viewer-size').textContent = `${item.width} × ${item.height}`;
  prevButton.disabled = !library.hasNeighbor(-1);
  nextButton.disabled = !library.hasNeighbor(1);
  viewerStage.scrollTo(0, 0);
}

function openViewer() {
  if (!preview || viewer.open) return;
  setActualSize(false);
  updateViewer(preview);
  viewer.showModal();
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
const textMode = document.querySelector<HTMLButtonElement>('[data-mode="text"]')!;

function useResult(targetMode: InputMode, item: Preview) {
  (targetMode === 'edit' ? editMode : pixelMode).click();
  addSources(targetMode, [item]);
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
zoomButton.addEventListener('click', () => setActualSize(!viewerStage.classList.contains('actual-size')));
viewer.addEventListener('keydown', event => {
  if (viewerStage.classList.contains('actual-size')) return;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault();
    library.move(event.key === 'ArrowLeft' ? -1 : 1);
  }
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
    if (mode === 'pixelate') textMode.click();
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

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  setBusy(true);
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
    progress.onmessage = stage => message(status, stage);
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
    message(status, '');
  } catch (error) {
    message(status, String(error), true);
  } finally {
    setBusy(false);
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
