# Acme Studio

双击 **Acme Studio.exe**，从顶栏进入「音效」或「图像」。在音效页描述声音、填写可选的负面提示词、设置时长和采样步数，然后生成。试听满意后点「导出 WAV」，只填文件名。WAV 和 PNG 都保存在工作台的 `Outputs` 文件夹，同名文件不会覆盖。

图像页使用本地 MOSS-Image。选择画幅后，修改宽或高会按比例联动并对齐模型尺寸。选「自定义」可以独立设置宽高（16 像素的倍数）。文生图和版式的输出统一限制在 0.25–2 M 像素，1 M 按 1024 × 1024 计算。文生图和版式可打开「提示词增强」。点击生成时，工作台会先用本地 Comfy 模板增强正向提示词，再自动生成图像，表单保留原文。版式可以拖动文字框和物体框，拖右下角缩放。点选画布上的框或用下拉菜单切换，下方只显示当前框的设置。换画幅时，每个框保留相对位置和大小。文生图和版式的 CFG 都是 3.0。

「4× 像素化」可以打开本地图，也可以拖入左侧成品。把图拖到「4× 像素化」标签上，可直接切换模式并使用该图。清晰度优化和最邻近放大默认开启。透明区域以白底参与 RGB 像素化。图像先降到四分之一宽高，再用最邻近放大到原尺寸并保存为 PNG。关闭放大即可保存小图，宽高不能整除时向上取整。

顶栏的「提示词反推」使用已有的本地 MOSS-Image Qwen 权重分析参考图。可以选取、拖入或粘贴图片，也可以从图像成品预览点「反推提示词」。整图复现会保留画面主要内容，提取画风和借用构图可以指定新主体，成图修词需要参考图、生成结果和原正向提示词。每次会返回各一份可编辑的中文和英文详细提示词。选好语言后可以复制或点「带入文生图」，再确认生成设置。最近结果和手动保存的画风模板存在本机，只保存文字和分析结果。

文生图、版式和音效的「数量」可设为 1–16，默认 1。批量时逐个生成，每个成品使用不同的种子并立即加入左侧列表。取消批量后保留已生成的成品。图像保存在工作台的 `Library/png/<成品编号>/result.png`，音效保存在 `Library/wav/<成品编号>/result.wav`。选中生成图后，点预览下方的「复用提示词」可回到作品的生成模式并填入原始正负提示词。版式框需要在当前表单中设置。旧的改图成品会将提示词填入文生图。双击缩略图或图像预览可打开大图。大图支持滑杆或滚轮缩放、拖动查看细节、适合窗口、100% 和前后切换。窄窗口可直接在「生成设置」和「成品预览」间切换。生成任务可取消，取消后的下一次生成会重新加载权重。每条成品右侧的「×」可以删除库文件，已导出到 `Outputs` 的副本会保留。

上一级 `Models` 统一存放 `MOSS-Image`、`MOSS-SoundEffect-v2.0` 和 `pixel4x.pt`。同级的 `Image Runtime` 保存 Python 和内置的 ComfyUI 推理核心。Acme Studio 自己启动这个运行时，Comfy Desktop 可以卸载。相同类型的任务会复用已加载的模型。连续像素化也会复用 Pixel4x 权重。切换图像与音效时，工作台释放上一类任务的模型。

提示词支持中文或英文。工作台建议先写具体的声源和动作，再按需要补充节奏、录音距离或尾音。例如「近距离录下木门锁扣合上的一声清脆咔哒，尾音很短」。负面提示词可以写「背景音乐、人声」。

桌面版调用 [MOSS SoundEffect v2.0 官方管线](https://github.com/OpenMOSS/MOSS-TTS/tree/main/moss_soundeffect_v2)。时长 0.1–30 秒，默认 10 秒；采样步数 50–150，默认 100。其余生成设置沿用官方默认值（CUDA / BF16、CFG 4、sigma shift 5，单次生成种子为 0）。输出为 48 kHz 单声道、16 位 PCM WAV。首次生成加载本地模型，之后复用。官方管线对固定长度做采样后再按时长裁切，填短时长未必会缩短等待时间。

文本编码器使用 BF16。DiT 的时间步嵌入和投影使用 FP32，其余权重使用 BF16，音频解码器使用 FP32。若模型目录有 `transformer/diffusion_pytorch_model.bf16-fp32.safetensors`，工作台会直接加载这份权重。显存充足时，模型权重在首次生成期间分阶段上传，后续生成直接复用，关闭工作台后释放。显存不足时，工作台改为按阶段在系统内存和显存之间调度权重，同一个进程仍然复用已加载的模型。

## 给 AI 或脚本调用

桌面和 CLI 共享同一套 Python 引擎。以下是在工作台目录执行的 PowerShell 示例：

```powershell
& '.\BIRD Audio CLI.exe' schema
& '.\BIRD Audio CLI.exe' generate --prompt 'One crisp wooden latch click as a door shuts, close mic, dry and short.' --negative-prompt 'music, speech' --duration 0.8 --steps 100 --out '.\Outputs\door-latch.wav'
& '.\BIRD Audio CLI.exe' check '.\Outputs\door-latch.wav' --expect-duration 0.8 --expect-rate 48000 --expect-channels 1 --max-trailing-silence 0.2 --waveform
```

CLI 在标准输出返回 JSON。`generate` 返回路径、种子和基础指标。可以用 `--seed` 指定种子，或用 `generate --request .\job.json` 的 `count` 字段批量生成，参数见 `schema`。`check` 检查时长、格式、峰值、满幅采样、首尾静音和循环接缝差；退出码 0 为通过、2 为指标未通过、1 为错误。实际声音是否合适仍需试听。

## 环境与构建

EXE 使用 Windows WebView2 打开独立窗口。保留同级的 `.venv` 和 `src`，以及上一级的 `Models` 目录。运行 `src\setup.cmd` 可补齐 MOSS 所需的依赖。它复用 `D:\AI\Anaconda\envs\pytorch` 的 PyTorch 和工作台已有的 TorchAudio。

重新构建时，使用 Node.js、Rust 和带 C++ 工具的 Visual Studio Build Tools 执行 `src\build.ps1`。它会生成桌面 EXE 和音效 CLI EXE。若要从现有的 Comfy Desktop 安装重新准备图像运行时，可用 Python 执行 `src\setup_image.py`，参数为原安装数据目录，默认是 `D:\Comfy-Desktop`。
