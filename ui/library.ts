import { convertFileSrc, invoke } from '@tauri-apps/api/core';

export type LibraryItem = { id: string; title: string; created_at: number; path: string };

export function resultLibrary<T extends LibraryItem>(
  kind: 'png' | 'wav', list: HTMLElement, detail: (item: T) => string,
  show: (item: T) => void, showError: (error: string) => void,
) {
  const items = new Map<string, T>();
  let selected = '';

  function select(item: T) {
    selected = item.id;
    for (const button of Array.from(list.querySelectorAll('button'))) {
      button.setAttribute('aria-pressed', String(button.dataset.result === selected));
    }
    show(item);
  }

  function render() {
    const newest = [...items.values()].sort((a, b) => b.created_at - a.created_at);
    list.replaceChildren(...newest.map(item => {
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
        button.append(thumb);
      }
      const info = document.createElement('span');
      const title = document.createElement('strong');
      title.textContent = item.title;
      const subtitle = document.createElement('small');
      subtitle.textContent = detail(item) + ' · ' + new Date(item.created_at).toLocaleString();
      info.append(title, subtitle);
      button.append(info);
      button.addEventListener('click', () => select(item));
      return button;
    }));
    list.hidden = !newest.length;
    return newest[0];
  }

  void invoke<T[]>('list_results', { kind }).then(saved => {
    for (const item of saved) if (!items.has(item.id)) items.set(item.id, item);
    const newest = render();
    if (!selected && newest) select(newest);
  }).catch(error => showError('无法读取成品列表：' + String(error)));

  return {
    add(item: T) {
      items.set(item.id, item);
      render();
      select(item);
    },
  };
}
