import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { runBatch } from './batch';
import { resultLibrary, type LibraryItem } from './library';
import './studio.css';

function el<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

const form = el<HTMLFormElement>('generate');
const prompt = el<HTMLTextAreaElement>('prompt');
const negativePrompt = el<HTMLInputElement>('negative-prompt');
const duration = el<HTMLInputElement>('duration');
const steps = el<HTMLInputElement>('steps');
const count = el<HTMLInputElement>('sound-count');
const cancel = el<HTMLButtonElement>('sound-cancel');
const run = el<HTMLButtonElement>('run');
const status = el('status');
const musicModel = el<HTMLSelectElement>('bgm-model');
const musicSeed = el<HTMLInputElement>('music-seed');
const musicAbc = el<HTMLTextAreaElement>('music-abc');
const reuseAbc = el<HTMLButtonElement>('reuse-abc');
const audioModes = document.querySelectorAll<HTMLButtonElement>('[data-audio-mode]');
const controls = form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement | HTMLSelectElement>('input, textarea, button, select');
document.addEventListener('invalid', event => {
  const disclosure = (event.target as HTMLElement).closest<HTMLDetailsElement>('details');
  if (disclosure) disclosure.open = true;
}, true);
const result = el('result');
const audio = el<HTMLAudioElement>('audio');
const seek = el<HTMLInputElement>('seek');
const play = el<HTMLButtonElement>('play');
const openExport = el<HTMLButtonElement>('open-export');
const dialog = el<HTMLDialogElement>('export-dialog');
const filename = el<HTMLInputElement>('filename');
const save = el<HTMLButtonElement>('save');
const exportError = el('export-error');
const svg = document.querySelector('#waveform')!;

type Preview = LibraryItem & {
  duration: number; waveform: number[];
  clipped_frames: number; issues: string[];
  model?: string; abc?: string; prompt?: string; requested_duration?: number;
  sample_rate: number; channels: number;
};

let latest: Preview | undefined;
let bars: SVGRectElement[] = [];
let audioMode = 'sfx';
const audioDrafts: Record<string, { prompt: string; duration: string; count: string }> = {
  sfx: { prompt: '', duration: '10', count: '1' },
  bgm: { prompt: '', duration: '60', count: '1' },
};
const musicNames: Record<string, string> = { yue2: 'YuE2', sa3: 'Stable Audio 3 Medium' };

function syncAudioMode() {
  const bgm = audioMode === 'bgm';
  const score = musicModel.value === 'yue2';
  el('bgm-model-field').hidden = el('bgm-advanced').hidden = !bgm;
  el('sfx-advanced').hidden = el('audio-examples').hidden = bgm;
  el('music-abc-field').hidden = !score;
  steps.disabled = negativePrompt.disabled = bgm;
  musicAbc.disabled = !bgm || !score;
  musicSeed.disabled = !bgm;
  duration.min = bgm ? '5' : '0.1';
  duration.max = bgm ? '180' : '30';
  el('audio-duration-label').textContent = bgm && score ? '最长时长' : '时长';
  el('audio-prompt-label').textContent = bgm ? '音乐描述' : '声音描述';
  el('prompt-hint').textContent = bgm
    ? '描述场景、情绪、乐器和速度。YuE2 会先写器乐乐谱，再生成音乐。'
    : '中英文均可。先描述声源和动作，再补充节奏、距离或尾音。';
  prompt.placeholder = bgm ? '开阔旷野，圆号与弦乐，96 BPM，宏大而带一点冒险感。' : examples.click[1];
  run.querySelector('span')!.textContent = bgm ? '生成背景音乐' : '生成音效';
}

audioModes.forEach(button => button.addEventListener('click', () => {
  const next = button.dataset.audioMode!;
  if (run.disabled || next === audioMode) return;
  audioDrafts[audioMode] = { prompt: prompt.value, duration: duration.value, count: count.value };
  audioMode = next;
  const draft = audioDrafts[next];
  prompt.value = draft.prompt;
  duration.value = draft.duration;
  count.value = draft.count;
  audioModes.forEach(item => item.setAttribute('aria-pressed', String(item === button)));
  syncAudioMode();
  message(status, '');
}));
const previousMusicModel = localStorage.getItem('studio-bgm-model');
if (previousMusicModel && musicNames[previousMusicModel]) musicModel.value = previousMusicModel;
musicModel.addEventListener('change', () => {
  localStorage.setItem('studio-bgm-model', musicModel.value);
  syncAudioMode();
});
reuseAbc.addEventListener('click', () => {
  if (!latest?.abc || run.disabled) return;
  audioModes[1].click();
  musicModel.value = 'yue2';
  syncAudioMode();
  prompt.value = latest.prompt ?? latest.title;
  duration.value = String(latest.requested_duration ?? Math.max(5, Math.ceil(latest.duration)));
  musicAbc.value = latest.abc;
  el<HTMLDetailsElement>('bgm-advanced').open = true;
  musicAbc.focus();
});

const examples: Record<string, [number, string]> = {
  click: [0.5, 'One short, crisp button click, a tight mechanical snap with a soft low tick, close mic, dry, quick decay.'],
  steps: [2.3, 'Three distinct footsteps crunching on loose gravel at a steady walking pace, close mic, outdoors, dry and detailed.'],
  impact: [1.3, 'A heavy wooden crate drops flat onto stone, one sharp rattle followed by a deep thud and a short warehouse echo.'],
  rain: [8, 'Steady light rain tapping a closed window, soft intermittent droplets on the glass, heard from a quiet room, even throughout.'],
};

document.querySelectorAll<HTMLButtonElement>('[data-example]').forEach(button => {
  button.addEventListener('click', () => {
    const [seconds, text] = examples[button.dataset.example!];
    prompt.value = text;
    duration.value = String(seconds);
    prompt.focus();
  });
});

function message(target: HTMLElement, text: string, error = false) {
  target.textContent = text;
  target.classList.toggle('error', error);
}

const release = el<HTMLButtonElement>('release-engine');
const engineFeedback = el('engine-status');
const modelLabels: Record<string, string> = {
  idle: '模型未加载', audio: '音效模型已加载', image: '图像模型已加载',
  pixel: '像素化模型已加载', external: '模型由另一会话（如 MCP）占用',
  reserved: '本会话保留显卡', busy: '模型正在处理任务',
  flux3: 'FLUX.3 图像编辑已加载', yue2: 'YuE2 已加载', sa3: 'Stable Audio 3 已加载',
};
let lastRelease = '';
async function refreshEngineStatus() {
  if (release.disabled || document.hidden) return;
  try {
    const state = await invoke<string>('engine_status');
    message(engineFeedback, [modelLabels[state] ?? '模型状态未知', lastRelease].filter(Boolean).join(' · '));
  } catch {
    message(engineFeedback, '模型状态不可用');
  }
}
void refreshEngineStatus();
window.setInterval(refreshEngineStatus, 8000);
window.addEventListener('focus', refreshEngineStatus);
release.addEventListener('click', async () => {
  const feedback = el('engine-status');
  release.disabled = true;
  try {
    await invoke('release_engine');
    lastRelease = '已释放本会话模型';
    message(feedback, lastRelease);
  } catch (error) {
    message(feedback, String(error), true);
  } finally {
    release.disabled = false;
    if (!feedback.classList.contains('error')) void refreshEngineStatus();
  }
});

function timeText(seconds: number) {
  const tenths = Math.floor(seconds * 10 + 1e-6);
  return Math.floor(tenths / 600) + ':' +
    String(Math.floor(tenths / 10) % 60).padStart(2, '0') + '.' + tenths % 10;
}

function updatePlayback() {
  if (!latest) return;
  const progress = audio.currentTime / (audio.duration || latest.duration);
  seek.value = String(Math.round(progress * 1000));
  bars.forEach((bar, i) => bar.classList.toggle('played', i + 0.5 <= progress * bars.length));
  el('time').textContent = timeText(audio.currentTime) + ' / ' + timeText(latest.duration);
  play.textContent = audio.paused ? '▶ 试听' : 'Ⅱ 暂停';
}

function showPreview(preview: Preview | undefined) {
  latest = preview;
  result.removeAttribute('title');
  reuseAbc.hidden = !preview?.abc;
  el('audio-format').textContent = preview
    ? `WAV · ${preview.sample_rate / 1000} kHz · ${preview.channels === 2 ? '立体声' : '单声道'}` : '';
  if (!preview) {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    bars = [];
    svg.replaceChildren();
    el('empty').hidden = false;
    el('time').textContent = '0:00.0 / —';
    seek.value = '0';
    play.textContent = '▶ 试听';
    play.disabled = seek.disabled = openExport.disabled = true;
    message(result, '');
    return;
  }
  const width = 800 / preview.waveform.length;
  bars = preview.waveform.map((peak, i) => {
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    const height = Math.max(1, 76 * peak);
    rect.setAttribute('x', String(i * width));
    rect.setAttribute('width', String(width * 0.62));
    rect.setAttribute('y', String(42 - height / 2));
    rect.setAttribute('height', String(height));
    rect.setAttribute('rx', '1');
    return rect;
  });
  svg.replaceChildren(...bars);
  el('empty').hidden = true;
  filename.value = (preview.model ? 'bgm-' : 'sfx-') + Date.now();
  audio.src = convertFileSrc(preview.path);
  play.disabled = seek.disabled = openExport.disabled = run.disabled;
  updatePlayback();
  if (preview.clipped_frames) {
    message(result, '检测到满幅采样，建议试听确认。', true);
  } else if (preview.issues.includes('below_silence_threshold')) {
    message(result, '音量很低，建议试听或重新生成。', true);
  } else {
    message(result, '');
  }
}

const library = resultLibrary('wav', el('sound-library'), (item: Preview) =>
  [timeText(item.duration), musicNames[item.model ?? '']].filter(Boolean).join(' · '),
  showPreview, error => message(result, error, true), () => {}, () => !run.disabled);
syncAudioMode();

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (run.disabled) return;
  const text = prompt.value.trim();
  if (!text) {
    message(status, audioMode === 'bgm' ? '请输入音乐描述。' : '请输入声音描述。', true);
    prompt.focus();
    return;
  }
  controls.forEach(control => { control.disabled = true; });
  audioModes.forEach(button => { button.disabled = true; });
  reuseAbc.disabled = true;
  openExport.disabled = true;
  play.disabled = true;
  seek.disabled = true;
  audio.pause();
  message(status, '正在准备生成…');
  run.querySelector('span')!.textContent = '生成中…';
  const total = count.valueAsNumber;
  const bgm = audioMode === 'bgm';
  try {
    await runBatch(total, cancel, (value, error) => message(status, value, error),
      (progress, seed) => bgm ? invoke<Preview>('generate_music', {
        data: { model: musicModel.value, prompt: text, duration: duration.valueAsNumber,
          abc: musicModel.value === 'yue2' ? musicAbc.value : '', seed },
        progress,
      }) : invoke<Preview>('generate', {
        prompt: text, negativePrompt: negativePrompt.value.trim(),
        duration: duration.valueAsNumber, steps: steps.valueAsNumber,
        seed: total === 1 ? 0 : seed, progress,
      }), library.add, bgm && musicSeed.value !== '' ? musicSeed.valueAsNumber : undefined);
  } finally {
    controls.forEach(control => { control.disabled = false; });
    audioModes.forEach(button => { button.disabled = false; });
    reuseAbc.disabled = false;
    play.disabled = seek.disabled = openExport.disabled = !latest;
    syncAudioMode();
  }
});

play.addEventListener('click', () => {
  if (audio.paused) {
    void audio.play().catch(() => message(result, '无法播放这段预览音频。', true));
  } else {
    audio.pause();
  }
});
seek.addEventListener('input', () => {
  if (Number.isFinite(audio.duration)) audio.currentTime = audio.duration * seek.valueAsNumber / 1000;
});
for (const event of ['loadedmetadata', 'timeupdate', 'play', 'pause', 'ended']) audio.addEventListener(event, updatePlayback);

openExport.addEventListener('click', () => {
  message(exportError, '');
  dialog.showModal();
  filename.select();
});
el('close-export').addEventListener('click', () => dialog.close());
el<HTMLFormElement>('export').addEventListener('submit', async event => {
  event.preventDefault();
  if (save.disabled || !latest) return;
  save.disabled = true;
  try {
    const path = await invoke<string>('export', { kind: 'wav', id: latest.id, name: filename.value });
    dialog.close();
    message(result, '已保存：' + path.split(/[\\/]/).pop());
    result.title = path;
  } catch (error) {
    message(exportError, String(error), true);
  } finally {
    save.disabled = false;
  }
});
