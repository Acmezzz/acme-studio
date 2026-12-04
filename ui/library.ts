import { convertFileSrc, invoke } from '@tauri-apps/api/core';

export type LibraryItem = { id: string; title: string; created_at: number; path: string; thumbnail?: string };
export const imageDragType = 'application/x-acme-image-id';

const search = document.querySelector<HTMLInputElement>('#library-search')!;
const count = document.querySelector('#library-count')!;
const empty = document.querySelector('#library-empty')!;
const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const deleteDialog = document.querySelector<HTMLDialogElement>('#library-delete-dialog')!;
const deleteConfirm = document.querySelector<HTMLButtonElement>('#library-delete-confirm')!;
const deleteCancel = document.querySelector<HTMLButtonElement>('#library-delete-cancel')!;
const deleteError = document.querySelector('#library-delete-error')!;
let deleteResult: (() => Promise<void>) | undefined;

deleteCancel.addEventListener('click', () => deleteDialog.close());
deleteDialog.addEventListener('cancel', event => { if (deleteConfirm.disabled) event.preventDefault(); });
document.querySelector('#library-delete-form')!.addEventListener('submit', async event => {
  event.preventDefault();
  if (deleteConfirm.disabled || !deleteResult) return;
  deleteConfirm.disabled = deleteCancel.disabled = true;
  deleteError.textContent = '';
  try {
    await deleteResult();
    deleteDialog.close();
  } catch (error) {
    deleteError.textContent = String(error);
  } finally {
    deleteConfirm.disabled = deleteCancel.disabled = false;
  }
});

export function showLibrary(image: boolean) {
  document.getElementById('sound-library')!.hidden = image;
  document.getElementById('image-library')!.hidden = !image;
  search.value = '';
  search.dispatchEvent(new Event('input'));
}

export function resultLibrary<T extends LibraryItem>(
  kind: 'png' | 'wav', list: HTMLElement, detail: (item: T) => string,
  show: (item: T | undefined) => void, showError: (error: string) => void,
  onDeleted: (item: T) => void, canDelete: () => boolean, open?: () => void,
) {
  const items = new Map<string, T>();
  let selected = '';
  let loading = true;
  let failed = false;
  let refreshing = false;
  let changes = 0;
  let visible: T[] = [];

  function select(item: T | undefined) {
    selected = item?.id ?? '';
    for (const button of Array.from(list.querySelectorAll<HTMLButtonElement>('[data-result]'))) {
      button.setAttribute('aria-pressed', String(button.dataset.result === selected));
    }
    show(item);
  }

  function render() {
    const newest = [...items.values()].sort((a, b) => b.created_at - a.created_at);
    const query = search.value.trim().toLocaleLowerCase();
    visible = newest.filter(item => item.title.toLocaleLowerCase().includes(query));
    list.replaceChildren(...visible.map(item => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.result = item.id;
      button.title = item.title;
      button.setAttribute('aria-pressed', String(item.id === selected));
      if (kind === 'png') {
        const thumb = document.createElement('img');
        thumb.loading = 'lazy';
        thumb.src = convertFileSrc(item.thumbnail ?? item.path);
        thumb.alt = '';
        thumb.draggable = false;
        button.append(thumb);
        button.draggable = true;
        button.addEventListener('dragstart', event => {
          if (!event.dataTransfer) return;
          event.dataTransfer.effectAllowed = 'copy';
          event.dataTransfer.setData(imageDragType, item.id);
        });
      }
      const info = document.createElement('span');
      const title = document.createElement('strong');
      title.textContent = item.title;
      const subtitle = document.createElement('small');
      subtitle.textContent = detail(item) + ' · ' + dateFormat.format(item.created_at);
      info.append(title, subtitle);
      button.append(info);
      button.addEventListener('click', () => select(item));
      if (open) button.addEventListener('dblclick', open);
      const remove = document.createElement('button');
      remove.className = 'library-remove';
      remove.type = 'button';
      remove.textContent = '×';
      remove.title = remove.ariaLabel = '删除成品：' + item.title;
      remove.addEventListener('click', () => {
        if (!canDelete()) {
          showError('请等当前任务完成后再删除成品。');
          return;
        }
        document.querySelector('#library-delete-title')!.textContent = item.title;
        deleteError.textContent = '';
        deleteResult = async () => {
          if (!canDelete()) throw new Error('请等当前任务完成后再删除成品。');
          await invoke('delete_result', { kind, id: item.id });
          changes++;
          const index = visible.indexOf(item);
          items.delete(item.id);
          render();
          if (selected === item.id) select(visible[index] ?? visible.at(-1));
          onDeleted(item);
        };
        deleteDialog.showModal();
      });
      const row = document.createElement('div');
      row.className = 'library-row';
      row.append(button, remove);
      return row;
    }));
    if (!list.hidden) {
      count.textContent = query ? `${visible.length} / ${newest.length}` : String(newest.length);
      empty.textContent = loading ? '正在读取成品…'
        : failed ? '成品列表读取失败。'
        : query ? '没有匹配的成品。' : '生成或处理的成品会出现在这里。';
      empty.toggleAttribute('hidden', visible.length > 0);
    }
    return newest[0];
  }

  search.addEventListener('input', () => { if (!list.hidden) render(); });
  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    const before = changes;
    try {
      const saved = await invoke<T[]>('list_results', { kind });
      if (before !== changes) return;
      const present = new Set(saved.map(item => item.id));
      for (const [id, item] of items) {
        if (!present.has(id)) {
          items.delete(id);
          onDeleted(item);
        }
      }
      for (const item of saved) items.set(item.id, item);
      loading = failed = false;
      const newest = render();
      if (!items.has(selected)) select(newest);
    } catch (error) {
      loading = false;
      failed = true;
      render();
      showError('无法读取成品列表：' + String(error));
    } finally {
      refreshing = false;
    }
  }
  window.addEventListener('focus', () => { void refresh(); });
  void refresh();

  function neighbor(offset: number) {
    const index = visible.findIndex(item => item.id === selected);
    return index < 0 ? undefined : visible[index + offset];
  }

  return {
    get(id: string) { return items.get(id); },
    add(item: T) {
      changes++;
      items.set(item.id, item);
      if (!list.hidden) search.value = '';
      render();
      select(item);
      if (!list.hidden) list.scrollTop = 0;
    },
    hasNeighbor(offset: number) { return Boolean(neighbor(offset)); },
    move(offset: number) {
      const item = neighbor(offset);
      if (item) {
        select(item);
        list.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
      }
    },
  };
}
