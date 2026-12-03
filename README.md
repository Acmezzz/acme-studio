# BIRD Audio

双击 **BIRD Audio.exe**，在同一个窗口描述音效、设置时长并生成。种子可以留空；填回应的种子可用相同描述和时长重现一轮生成。试听满意后点「导出 WAV」，只填文件名，文件保存在工作台的 `Outputs` 文件夹。同名文件不会覆盖。未导出的预览会随程序关闭清理。

提示词建议用英文，写具体的 **声源 → 动作或节奏 → 录音距离、空间和尾音**。例如 `One short wooden door latch click, close mic, dry, quick decay.`。此工具使用 Small SFX 权重，不需要加类别标签。描述想听到的声音；桌面端没有负面提示词输入框。写法改编自 [Stability AI 提示词指南](https://stability.ai/guides/stable-audio-3-prompt-guide)。

桌面版固定用 CUDA / FP16，沿用 Small SFX 的 8 步采样和 CFG 1，默认输出 44.1 kHz、立体声、16 位 PCM WAV。首次生成需要加载本地模型，之后复用。

## 给 AI 或脚本调用

桌面和 CLI 共享同一套 Python 引擎。以下是在工作台目录执行的 PowerShell 示例：

```powershell
& '.\BIRD Audio CLI.exe' schema
& '.\BIRD Audio CLI.exe' generate --prompt 'One crisp wooden latch click as a door shuts, close mic, dry and short.' --duration 0.8 --seed 42 --out '.\Outputs\door-latch.wav'
& '.\BIRD Audio CLI.exe' check '.\Outputs\door-latch.wav' --expect-duration 0.8 --expect-rate 44100 --expect-channels 2 --max-trailing-silence 0.2 --waveform
```

CLI 在标准输出返回 JSON。`generate` 返回路径、种子和基础指标。批量、参考音频、局部重做或续写可通过 `generate --request .\job.json` 调用，参数见 `schema`。`check` 检查时长、格式、峰值、满幅采样、首尾静音和循环接缝差；退出码 0 为通过、2 为指标未通过、1 为错误。实际声音是否合适仍需试听。

## 环境与构建

EXE 使用 Windows WebView2 打开独立窗口。保留同级的 `.venv`、`src`，以及上一级的 `stabilityai--stable-audio-3-small-sfx` 模型目录。恢复 Python 环境运行 `src\setup.cmd`（使用 `D:\AI\Anaconda\envs\pytorch\python.exe`）。

重新构建：安装 Node.js、Rust 和带 C++ 工具的 Visual Studio Build Tools，再运行 `src\build.ps1`。它会在工作台目录生成桌面 EXE 和 CLI EXE。
