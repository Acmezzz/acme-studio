import { convertFileSrc, invoke } from '@tauri-apps/api/core';

export type LibraryItem = { id: string; title: string; created_at: number; path: string };
export const imageDragType = 'application/x-acme-image-id';

const search = document.querySelector<HTMLInputElement>('#library-search')!;
const count = document.querySelector('#library-count')!;
const empty = document.querySelector('#library-empty')!;
const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export function showLibrary(image: boolean) {
  document.getElementById('sound-library')!.hidden = image;
  document.getElementById('image-library')!.hidden = !image;
  search.value = '';
  search.dispatchEvent(new Event('input'));
}

export function resultLibrary<T extends LibraryItem>(
  kind: 'png' | 'wav', list: HTMLElement, detail: (item: T) => string,
  show: (item: T) => void, showError: (error: string) => void, open?: () => void,
) {
  const items = new Map<string, T>();
  let selected = '';
  let loading = true;
  let failed = false;
  let visible: T[] = [];

  function select(item: T) {
    selected = item.id;
    for (const button of Array.from(list.querySelectorAll('button'))) {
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
        thumb.src = convertFileSrc(item.path);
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
      return button;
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
  void invoke<T[]>('list_results', { kind }).then(saved => {
    for (const item of saved) if (!items.has(item.id)) items.set(item.id, item);
    loading = false;
    const newest = render();
    if (!selected && newest) select(newest);
  }).catch(error => {
    loading = false;
    failed = true;
    render();
    showError('无法读取成品列表：' + String(error));
  });

  function neighbor(offset: number) {
    const index = visible.findIndex(item => item.id === selected);
    return index < 0 ? undefined : visible[index + offset];
  }

  return {
    get(id: string) { return items.get(id); },
    add(item: T) {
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
