import { Channel, invoke } from '@tauri-apps/api/core';

let running = false;

export async function runBatch<T>(
  total: number,
  button: HTMLButtonElement,
  report: (text: string, error?: boolean) => void,
  generate: (progress: Channel<string>, seed: number) => Promise<T>,
  save: (result: T) => void,
  seed?: number,
) {
  if (running) {
    report('已有任务在运行，请等它完成或取消后再试。', true);
    return false;
  }
  running = true;
  const firstSeed = seed ?? crypto.getRandomValues(new Uint32Array(1))[0];
  let completed = 0;
  let cancellation: Promise<void> | undefined;
  const cancel = () => {
    button.disabled = true;
    report('正在取消…');
    cancellation = invoke<void>('cancel_generation').catch(error => {
      cancellation = undefined;
      report(String(error), true);
      button.disabled = false;
    });
  };

  button.hidden = false;
  button.addEventListener('click', cancel);
  try {
    for (let index = 0; index < total && !cancellation; index++) {
      const prefix = total > 1 ? '第 ' + (index + 1) + ' / ' + total + ' 个 · ' : '';
      const progress = new Channel<string>();
      button.disabled = true;
      report(prefix + '正在准备…');
      progress.onmessage = stage => {
        if (completed !== index || cancellation) return;
        button.disabled = false;
        report(prefix + stage);
      };
      save(await generate(progress, (firstSeed + index) >>> 0));
      completed++;
    }
    if (completed === total) {
      report(total > 1 ? '已生成 ' + completed + ' 个成品。' : '');
      return true;
    }
    report('任务已取消。已保留 ' + completed + ' / ' + total + ' 个成品。');
  } catch (error) {
    if (cancellation) {
      report(total > 1 ? '任务已取消。已保留 ' + completed + ' / ' + total + ' 个成品。' : '任务已取消。');
    } else {
      const detail = String(error);
      const failure = detail.includes('1455') ? '系统可用内存不足。其他任务结束后再试。' : detail;
      report((total > 1 ? '已保留 ' + completed + ' / ' + total + ' 个成品。' : '') + failure, true);
    }
  } finally {
    await cancellation;
    button.removeEventListener('click', cancel);
    button.hidden = true;
    running = false;
  }
  return false;
}
