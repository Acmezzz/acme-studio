import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { runBatch } from './batch';
import { encodeImage } from './image-source';
import { imageDragType, type LibraryItem } from './library';

const modes = {
  recreate: ['整图复现', '保留主体、画风、构图和清晰可读的主要文字。'],
  style: ['提取画风', '沿用参考图的画法、配色和光影，可为新主体写一版。'],
  composition: ['借用构图', '保留位置、比例、裁切和留白，可为新主体写一版。'],
  revise: ['成图修词', '对照目标和成图，找出最影响相似度的差异并改写。'],
} as const;
type Mode = keyof typeof modes;
type Language = 'zh' | 'en';
type Format = 'full' | 'short';
type SlotIndex = 0 | 1;
type Source = { file: File; url: string; title: string } | { item: LibraryItem; url: string; title: string };
type PromptVersion = Record<Format | 'negative', string> & { revision?: string };
type Result = Record<Language, PromptVersion> & {
  details: { style: string[]; colors: string[]; uncertainty: string[] };
  size: [number, number];
};
type Saved = { id: string; time: number; title: string; mode: Mode; result: Result };
const historyKey = 'acme-reverse-history';
const templateKey = 'acme-reverse-style-templates';
const date = new Intl.DateTimeFormat(undefined, {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

function el<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

function readSaved(key: string): Saved[] {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '[]');
  } catch {
    return [];
  }
}

export function initReverse(
  getLibraryImage: (id: string) => LibraryItem | undefined,
  selectedImage: () => LibraryItem | undefined,
  applyPrompt: (positive: string, negative?: string) => boolean,
) {
  const panel = el('reverse-workspace');
  const form = el<HTMLFormElement>('reverse-form');
  const fields = el<HTMLFieldSetElement>('reverse-fields');
  const mode = el<HTMLSelectElement>('reverse-mode');
  const preset = el<HTMLSelectElement>('reverse-preset');
  const subject = el<HTMLInputElement>('reverse-subject');
  const old = el<HTMLTextAreaElement>('reverse-old');
  const readOld = el<HTMLButtonElement>('reverse-read-old');
  const run = el<HTMLButtonElement>('reverse-run');
  const cancel = el<HTMLButtonElement>('reverse-cancel');
  const editor = el('reverse-editor');
  const prompt = el<HTMLTextAreaElement>('reverse-prompt');
  const negative = el<HTMLTextAreaElement>('reverse-negative');
  const useNegative = el<HTMLInputElement>('reverse-use-negative');
  const history = el<HTMLSelectElement>('reverse-history');
  const templates = el<HTMLSelectElement>('reverse-templates');
  const deleteHistory = el<HTMLButtonElement>('reverse-history-delete');
  const deleteTemplate = el<HTMLButtonElement>('reverse-template-delete');
  const templateName = el<HTMLInputElement>('reverse-template-name');
  const langButtons = panel.querySelectorAll<HTMLButtonElement>('[data-reverse-lang]');
  const formatButtons = panel.querySelectorAll<HTMLButtonElement>('[data-reverse-format]');
  const workspaceButton = document.querySelector<HTMLButtonElement>('[data-workspace="reverse"]')!;
  const status = el('reverse-status');
  const resultStatus = el('reverse-result-status');
  const copyPrompt = el<HTMLButtonElement>('reverse-copy');
  const copyNegative = el<HTMLButtonElement>('reverse-copy-negative');
  const send = el<HTMLButtonElement>('reverse-apply');
  let busy = false;
  let fromHistory = readSaved(historyKey);
  let fromTemplates = readSaved(templateKey);
  let current: Saved | undefined;
  let language: Language = 'zh';
  let format: Format = 'full';
  const sources: [Source?, Source?] = [];
  const slots = ([0, 1] as const).map(createSlot);

  function message(target: HTMLElement, text = '', error = false) {
    target.textContent = text;
    target.classList.toggle('error', error);
  }

  function setSource(index: SlotIndex, value?: File | LibraryItem) {
    if (value instanceof File && (value.size > 20 * 1024 * 1024 ||
        !(value.type ? /^image\/(png|jpeg|webp)$/.test(value.type) : /\.(png|jpe?g|webp)$/i.test(value.name)))) {
      message(status, '请选择 20 MB 以内的 PNG、JPEG 或 WebP 图片。', true);
      return;
    }
    const previous = sources[index];
    if (previous && 'file' in previous) URL.revokeObjectURL(previous.url);
    sources[index] = value instanceof File
      ? { file: value, url: URL.createObjectURL(value), title: value.name || '剪贴板图片' }
      : value && { item: value, url: convertFileSrc(value.path), title: value.title };
    if (index === 1) old.value = '';
    message(status);
    renderSources();
  }

  function createSlot(index: SlotIndex) {
    const slot = document.createElement('div');
    slot.className = 'reverse-slot';
    const caption = document.createElement('div');
    caption.className = 'reverse-source-label';
    caption.textContent = index === 0 ? '参考图' : '生成结果';
    const drop = document.createElement('div');
    drop.className = 'source-drop reverse-drop';
    drop.tabIndex = 0;
    drop.setAttribute('aria-label', caption.textContent + '，可粘贴图片');
    const preview = document.createElement('img');
    preview.alt = index === 0 ? '参考图预览' : '生成结果预览';
    preview.draggable = false;
    const name = document.createElement('span');
    name.className = 'reverse-source-name';
    const actions = document.createElement('div');
    actions.className = 'reverse-actions';
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = 'image/png,image/jpeg,image/webp';
    picker.hidden = true;
    const choose = document.createElement('button');
    choose.type = 'button';
    const useSelected = document.createElement('button');
    useSelected.type = 'button';
    useSelected.textContent = '用当前成品';
    useSelected.title = '使用左侧选中的图像成品';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '移除';
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = '可拖放或粘贴';
    actions.append(choose, useSelected, remove);
    drop.append(preview, name, picker, actions, hint);
    slot.append(caption, drop);
    el('reverse-sources').append(slot);

    choose.addEventListener('click', () => picker.click());
    picker.addEventListener('change', () => {
      if (!busy && picker.files?.[0]) setSource(index, picker.files[0]);
      picker.value = '';
    });
    useSelected.addEventListener('click', () => {
      const item = selectedImage();
      if (item) setSource(index, item);
      else message(status, '请先在左侧选择一张图像成品。', true);
    });
    remove.addEventListener('click', () => {
      setSource(index);
      choose.focus();
    });
    drop.addEventListener('dragover', event => {
      if (busy || !event.dataTransfer?.types.some(type => type === imageDragType || type === 'Files')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      drop.classList.add('drop-active');
    });
    drop.addEventListener('dragleave', event => {
      if (!(event.relatedTarget instanceof Node) || !drop.contains(event.relatedTarget)) drop.classList.remove('drop-active');
    });
    drop.addEventListener('drop', event => {
      drop.classList.remove('drop-active');
      const transfer = event.dataTransfer;
      if (busy || !transfer) return;
      event.preventDefault();
      const value = getLibraryImage(transfer.getData(imageDragType)) ?? transfer.files[0];
      if (value) setSource(index, value);
    });
    document.addEventListener('dragend', () => drop.classList.remove('drop-active'));
    return { slot, preview, name, choose, remove, hint };
  }

  function renderSources() {
    const selectedMode = mode.value as Mode;
    const comparing = selectedMode === 'revise';
    const migration = selectedMode === 'style' || selectedMode === 'composition';
    el('reverse-mode-hint').textContent = modes[selectedMode][1];
    el('reverse-subject-field').hidden = !migration;
    el('reverse-old-field').hidden = !comparing;
    readOld.disabled = !sources[1] || !('item' in sources[1]);
    slots[1].slot.hidden = !comparing;
    slots.forEach(({ preview, name, choose, remove, hint }, index) => {
      const source = sources[index];
      if (source) preview.src = source.url;
      else preview.removeAttribute('src');
      preview.hidden = name.hidden = remove.hidden = !source;
      hint.hidden = Boolean(source);
      name.textContent = name.title = source?.title ?? '';
      choose.textContent = source ? '更换图片' : '选择图片';
    });
  }

  function renderSaved() {
    const fill = (select: HTMLSelectElement, button: HTMLButtonElement, entries: Saved[], empty: string, stamp: boolean) => {
      select.replaceChildren(new Option(entries.length ? '选择一条记录' : empty, ''),
        ...entries.map(entry => new Option(stamp ? `${date.format(entry.time)} · ${entry.title}` : entry.title, entry.id)));
      select.value = entries.some(entry => entry.id === current?.id) ? current!.id : '';
      select.disabled = entries.length === 0;
      button.disabled = !select.value;
    };
    fill(history, deleteHistory, fromHistory, '暂无历史', true);
    fill(templates, deleteTemplate, fromTemplates, '暂无画风模板', false);
  }

  function persist(key: string, entries: Saved[], target = resultStatus) {
    try {
      localStorage.setItem(key, JSON.stringify(entries));
      return true;
    } catch {
      message(target, '写入本地记录失败。', true);
      return false;
    }
  }

  function updateOutputActions() {
    copyPrompt.disabled = !prompt.value.trim();
    copyNegative.disabled = !negative.value.trim();
    send.disabled = busy || copyPrompt.disabled;
  }

  function renderVariant() {
    if (!current) return;
    const version = current.result[language];
    prompt.value = version[format];
    negative.value = version.negative;
    langButtons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.reverseLang === language)));
    formatButtons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.reverseFormat === format)));
    el('reverse-revision').hidden = !version.revision;
    el('reverse-revision-text').textContent = version.revision ?? '';
    message(resultStatus);
    updateOutputActions();
  }

  function showResult(entry: Saved) {
    current = structuredClone(entry);
    language = 'zh';
    format = 'full';
    el('reverse-empty').hidden = true;
    editor.hidden = false;
    el('reverse-result-mode').textContent = modes[entry.mode][0];
    const [width, height] = entry.result.size;
    const detail = entry.result.details;
    el('reverse-result-source').textContent = entry.title;
    useNegative.checked = false;
    el('reverse-template-row').hidden = entry.mode !== 'style';
    templateName.value = '';
    const rows = [
      ['参考图尺寸', `${width} × ${height} px`],
      ['风格', detail.style.join('、')],
      ['主色', detail.colors.join(' · ')],
      ['不确定项', detail.uncertainty.join('；')],
    ];
    el('reverse-details').replaceChildren(...rows.filter(([, value]) => value).flatMap(([label, value]) => {
      const term = document.createElement('dt');
      term.textContent = label;
      const content = document.createElement('dd');
      content.textContent = value;
      return [term, content];
    }));
    renderVariant();
    renderSaved();
  }

  function listenSaved(select: HTMLSelectElement, button: HTMLButtonElement, list: () => Saved[], update: (entries: Saved[]) => void) {
    select.addEventListener('change', () => {
      const entry = list().find(item => item.id === select.value);
      button.disabled = !entry;
      if (entry) showResult(entry);
    });
    button.addEventListener('click', () => {
      update(list().filter(item => item.id !== select.value));
      renderSaved();
    });
  }

  listenSaved(history, deleteHistory, () => fromHistory, entries => {
    if (persist(historyKey, entries, status)) fromHistory = entries;
  });
  listenSaved(templates, deleteTemplate, () => fromTemplates, entries => {
    if (persist(templateKey, entries, status)) fromTemplates = entries;
  });
  el('reverse-template-save').addEventListener('click', () => {
    const title = templateName.value.trim();
    if (!current || current.mode !== 'style') return;
    if (!title) {
      templateName.focus();
      message(resultStatus, '请填写模板名。', true);
      return;
    }
    const entry = { ...structuredClone(current), id: crypto.randomUUID(), time: Date.now(), title };
    const entries = [entry, ...fromTemplates];
    if (!persist(templateKey, entries)) return;
    fromTemplates = entries;
    renderSaved();
    el<HTMLDetailsElement>('reverse-saved').open = true;
    message(resultStatus, '已保存画风模板。');
  });

  langButtons.forEach(button => button.addEventListener('click', () => {
    language = button.dataset.reverseLang as Language;
    renderVariant();
  }));
  formatButtons.forEach(button => button.addEventListener('click', () => {
    format = button.dataset.reverseFormat as Format;
    renderVariant();
  }));
  prompt.addEventListener('input', () => {
    if (current) current.result[language][format] = prompt.value;
    updateOutputActions();
  });
  negative.addEventListener('input', () => {
    if (current) current.result[language].negative = negative.value;
    updateOutputActions();
  });

  function copy(button: HTMLButtonElement, field: HTMLTextAreaElement, label: string) {
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(field.value.trim());
        message(resultStatus, '已复制' + label + '。');
      } catch {
        field.focus();
        field.select();
        message(resultStatus, '无法写入剪贴板，已选中文本，可按 Ctrl+C。', true);
      }
    });
  }
  copy(copyPrompt, prompt, '正向提示词');
  copy(copyNegative, negative, '负向提示词');
  send.addEventListener('click', () => {
    const text = prompt.value.trim();
    if (text && !applyPrompt(text, useNegative.checked && negative.value.trim() ? negative.value.trim() : undefined)) {
      message(resultStatus, '请等图像工作台的任务完成后再带入。', true);
    }
  });

  mode.addEventListener('change', () => {
    message(status);
    renderSources();
  });
  readOld.addEventListener('click', async () => {
    const source = sources[1];
    if (!source || !('item' in source)) return;
    try {
      const saved = await invoke<{ positive: string }>('image_prompts', { id: source.item.id });
      if (sources[1] === source && !busy && mode.value === 'revise') {
        old.value = saved.positive;
        old.focus();
        message(status);
      }
    } catch (error) {
      if (sources[1] === source && !busy && mode.value === 'revise') message(status, String(error), true);
    }
  });
  document.addEventListener('paste', event => {
    if (panel.hidden || busy || !event.clipboardData) return;
    const file = Array.from(event.clipboardData.files).find(item => item.type.startsWith('image/'));
    if (!file) return;
    event.preventDefault();
    const focused = document.activeElement;
    const useGenerated = mode.value === 'revise' && (slots[1].slot.contains(focused) ||
      (!slots[0].slot.contains(focused) && sources[0] && !sources[1]));
    setSource(useGenerated ? 1 : 0, file);
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    const selectedMode = mode.value as Mode;
    const [reference, generated] = sources;
    if (!reference || (selectedMode === 'revise' && !generated)) {
      message(status, selectedMode === 'revise' ? '请选择参考图和生成结果。' : '请添加一张参考图。', true);
      return;
    }
    if (selectedMode === 'revise' && !old.value.trim()) {
      message(status, '请填入生成这张图时使用的提示词。', true);
      old.focus();
      return;
    }
    busy = run.disabled = fields.disabled = true;
    message(status, '正在读取参考图…');
    updateOutputActions();
    try {
      const inputs = selectedMode === 'revise' && generated ? [reference, generated] : [reference];
      const data = {
        mode: selectedMode,
        preset: preset.value,
        subject: subject.value.trim(),
        old_prompt: old.value.trim(),
        images: await Promise.all(inputs.map(async source => 'file' in source
          ? { encoded: await encodeImage(source.file) } : { id: source.item.id })),
      };
      let result: Result | undefined;
      const completed = await runBatch(1, cancel, (text, error) => message(status, text, error),
        progress => invoke<Result>('reverse_image', { data, progress }), value => { result = value; });
      if (completed && result) {
        const entry = { id: crypto.randomUUID(), title: reference.title.slice(0, 120), time: Date.now(), mode: selectedMode, result };
        fromHistory = [entry, ...fromHistory].slice(0, 30);
        showResult(entry);
        message(status, '反推完成。');
        persist(historyKey, fromHistory, status);
        if (window.matchMedia('(max-width: 970px)').matches && !panel.hidden) {
          editor.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
      }
    } catch (error) {
      message(status, String(error), true);
    } finally {
      busy = run.disabled = fields.disabled = false;
      updateOutputActions();
    }
  });

  renderSources();
  renderSaved();
  return {
    open(item: LibraryItem) {
      workspaceButton.click();
      if (busy) message(status, '反推任务正在运行，完成后可更换参考图。');
      else {
        setSource(0, item);
        run.focus();
      }
    },
    forget(id: string) {
      sources.forEach((source, index) => {
        if (source && 'item' in source && source.item.id === id) setSource(index as SlotIndex);
      });
    },
    isBusy() { return busy; },
  };
}
