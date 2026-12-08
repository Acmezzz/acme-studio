# Acme Studio

Acme Studio 是 Windows 上的本地游戏素材工作台。搭好下面的环境后，双击 **Game Assets Studio.exe** 使用桌面界面。WAV 和 PNG 默认导出到 `Outputs`。PNG 可填写项目资产的绝对路径，工作台会记住该目录。导出后可查看完整路径或打开所在文件夹。

「音频 → 背景音乐」可选择 YuE2 或 Stable Audio 3 Medium，默认 60 秒。SA3 直接按描述生成。YuE2 会先写 ABC 乐谱，将旋律和伴奏按器乐谱送入模型，再生成 WAV。YuE2 的时长是上限，音乐可能提前结束。在成品试听区点「复用 ABC 乐谱」可把音乐描述和乐谱回填，改好后再次生成。也可以从高级设置粘贴已有的 YuE2 双声部 ABC，其中 `Ins` 写旋律，`Vocal` 保留休止符和和弦。

「图像 → 图像编辑」使用 FLUX.3 Klein 蒸馏版 INT8，默认 Euler / Simple、16 步、CFG 1。第一张是原图，后面最多添加三张姿势、风格或物件参考图。提示词可用 `<ref_image_0>` 指代原图，`<ref_image_1>` 指代第一张附加参考。输出尺寸跟随原图，宽高对齐到 16 的倍数，较大的参考图缩到约 1 M 像素。透明输入以洋红底参与编辑，输出为 RGB PNG。

添加原图后可以在「版式编辑」里圈出多个对象，填写框内改动和可选的对象名称。FLUX.3 根据整张原图和区域指令输出完整成品。框用于定位对象，框外像素也可能随模型编辑发生变化。

图像页使用本地 MOSS-Image。选择画幅后，修改宽或高会按比例联动并对齐模型尺寸。选「自定义」可以独立设置宽高（16 像素的倍数）。文生图和版式的输出统一限制在 0.25–2 M 像素，1 M 按 1024 × 1024 计算。文生图和版式可打开「提示词增强」。点击生成时，工作台会先用本地 Comfy 模板增强正向提示词，再自动生成图像，表单保留原文。版式可以拖动文字框和物体框，拖右下角缩放。点选画布上的框或用下拉菜单切换，下方只显示当前框的设置。换画幅时，每个框保留相对位置和大小。版式框用于约束元素的位置与范围，每次生成一张合成 PNG。文生图和版式的 CFG 都是 3.0。

「4× 像素化」可以打开本地图，也可以拖入左侧成品。把图拖到「4× 像素化」标签上，可直接切换模式并使用该图。清晰度优化和最邻近放大默认开启。透明区域以白底参与 RGB 像素化。图像先降到四分之一宽高，再用最邻近放大到原尺寸并保存为 PNG。关闭放大即可保存小图，宽高不能整除时向上取整。

文生图、版式和音效的「数量」可设为 1–16，默认 1。批量时逐个生成并立即加入左侧列表。图像种子留空会自动生成，填写后将用它作为起始种子，批量时逐张加 1。取消批量后保留已生成的成品。图像保存在工作台的 `Library/png/<成品编号>/result.png`，音效保存在 `Library/wav/<成品编号>/result.wav`。

选中成品后，在「更多操作」里选择「复用提示词」回填模式和原始正负提示词。「复用整套设置」还会恢复画幅、种子、采样设置和版式框。旧成品只能恢复当时保存的信息。版式可把选中的成品叠在画板上描摹位置，底图只供预览。在「更多操作」里点「检查拼接」会在大图查看器中打开 2×2 平铺。滚轮以光标为中心缩放，放大后可拖动看接缝，也可用「100%」按原始像素尺寸检查。

「AI 放大」使用本地 Kandinsky ImageSR 2.0。可以添加本地图、拖入左侧成品，或在成品下点击「AI 放大」。可选 2× 或 4×，细节重绘默认 4。图像已有透明通道时会保留透明度。对于紫底、绿底等纯色素材，可勾选「放大后将纯色背景转透明」，调节容差后生成透明 PNG。导出时的透明裁边只移除已经透明的外圈。角色帧或素材表需要固定画布尺寸时，关闭透明裁边。

「跳层引导（SLG）」默认开启，调整 MOSS-Image 生成前半段的采样方式，可能改变画面结构。版式框用于指定元素的区域。「提示词增强」默认关闭，位于「高级设置」，打开后会先改写正向提示词再生图。

双击缩略图或图像预览可打开大图。大图支持滑杆或滚轮缩放、拖动查看细节、适合窗口、100% 和前后切换。窄窗口可直接在「生成设置」和「成品预览」间切换。生成任务可取消，取消后的下一次生成会重新加载权重。每条成品右侧的「×」可以删除库文件，已导出的副本会保留。

上一级 `Models` 统一存放 `MOSS-Image`、`MOSS-SoundEffect-v2.0` 和 `pixel4x.pt`。同级的 `Image Runtime` 保存 Python 和内置的 ComfyUI 推理核心。Acme Studio 自己启动这个运行时，Comfy Desktop 可以卸载。相同类型的任务会复用已加载的模型。连续像素化也会复用 Pixel4x 权重。切换图像与音效时，工作台释放上一类任务的模型。

提示词支持中文或英文。工作台建议先写具体的声源和动作，再按需要补充节奏、录音距离或尾音。例如「近距离录下木门锁扣合上的一声清脆咔哒，尾音很短」。负面提示词可以写「背景音乐、人声」。

桌面版调用 [MOSS SoundEffect v2.0 官方管线](https://github.com/OpenMOSS/MOSS-TTS/tree/main/moss_soundeffect_v2)。时长 0.1–30 秒，默认 10 秒；采样步数 50–150，默认 100。其余生成设置沿用官方默认值（CUDA / BF16、CFG 4、sigma shift 5，单次生成种子为 0）。输出为 48 kHz 单声道、16 位 PCM WAV。首次生成加载本地模型，之后复用。官方管线对固定长度做采样后再按时长裁切，填短时长未必会缩短等待时间。

文本编码器使用 BF16。DiT 的时间步嵌入和投影使用 FP32，其余权重使用 BF16，音频解码器使用 FP32。若模型目录有 `transformer/diffusion_pytorch_model.bf16-fp32.safetensors`，工作台会直接加载这份权重。显存充足时，模型权重在首次生成期间分阶段上传，后续生成直接复用，关闭工作台后释放。显存不足时，工作台改为按阶段在系统内存和显存之间调度权重，同一个进程仍然复用已加载的模型。

## 给 AI 或脚本调用

### MCP

在支持本地 stdio 的 MCP 客户端里，把命令设为本机 **Game Assets Studio.exe** 的绝对路径，参数设为 `--mcp`。例如，使用 JSON 配置的客户端可以写：

```json
{
  "mcpServers": {
    "acme-studio": {
      "command": "C:\\Tools\\Acme Studio\\Game Assets Studio.exe",
      "args": ["--mcp"]
    }
  }
}
```

在 Windows 上也可以用 Codex CLI 注册。把下方路径替换为实际的 EXE 路径，然后用 `codex mcp get acme-studio` 确认配置。

```powershell
codex mcp add acme-studio -- "C:\Tools\Acme Studio\Game Assets Studio.exe" --mcp
```

| 工具 | 用途 |
| --- | --- |
| `generate_sound` | 生成 1–16 个音效，可指定时长、步数、负向提示词和种子。 |
| `generate_music` | 用 YuE2 或 Stable Audio 3 Medium 生成 BGM，可传入 YuE2 ABC 乐谱。 |
| `generate_image` | 批量文生图或版式生图。版式框用画布百分比表示。 |
| `edit_image` | 用 FLUX.3 蒸馏版编辑图片。按顺序提供原图和参考图。可传入 `regions` 为各区域指定改动和可选的对象名称。 |
| `preview_layout` | 查看本地参考图或图库成品，在原图上预览编号版式框。 |
| `pixelate_image` | 4× 降采样，可开关清晰度优化和最邻近放大。 |
| `upscale_image` | Kandinsky 2×/4× 放大，可在放大后将纯色背景转透明。 |
| `list_assets` / `inspect_asset` | 分页读取成品。检查 PNG 时会随结果返回图像。 |
| `check_audio` | 量化检查音效时长、采样率、满幅、静音和循环接缝。 |
| `export_asset` / `delete_asset` | 按成品 ID 导出或删除。删除需要 `confirm: true`。 |
| `release_engine` | 释放当前 MCP 会话的模型显存。 |

复刻参考图时，让支持视觉的 Agent 先用 `preview_layout` 读取参考图（本地绝对路径 `path` 或图库成品 `id`），结合原图比例起草提示词和版式框。再用同一来源调用 `preview_layout`，在 `generation` 中传入准备生图的参数。返回的图片有按数组顺序编号的叠框，预览只用 CPU。检查主体位置、占比和裁切，必要时改框重看，确认后把返回的 `generation` 原样传给 `generate_image`。用 `inspect_asset` 打开成图，与参考图核对。版式框是位置提示，模型仍可能放大、移动或重复元素。

成品与桌面共用同一个库，切回桌面窗口时刷新。两次生成之间会保留模型。切换桌面和 MCP 之前，先在当前会话释放显存。桌面对应按钮在顶栏。MCP 客户端发起生成时，可按本机速度提高工具超时。

项目素材从「图像 → 导出 PNG」进入。远景可设置循环方向并检查接缝。透明道具可去掉外圈透明像素，也可按行列把已有透明底的素材表拆开。批量文件按网格从左到右、从上到下编号，启用透明裁边时会略过空格。再次导出同名素材并勾选替换，会沿用编辑器已有的素材 ID、占位尺寸和锚点。

### 音效 CLI

桌面和 CLI 共享同一套 Python 引擎。以下是在工作台目录执行的 PowerShell 示例：

```powershell
& '.\BIRD Audio CLI.exe' schema
& '.\BIRD Audio CLI.exe' generate --prompt 'One crisp wooden latch click as a door shuts, close mic, dry and short.' --negative-prompt 'music, speech' --duration 0.8 --steps 100 --out '.\Outputs\door-latch.wav'
& '.\BIRD Audio CLI.exe' check '.\Outputs\door-latch.wav' --expect-duration 0.8 --expect-rate 48000 --expect-channels 1 --max-trailing-silence 0.2 --waveform
```

CLI 在标准输出返回 JSON。`generate` 返回路径、种子和基础指标。可以用 `--seed` 指定种子，或用 `generate --request .\job.json` 的 `count` 字段批量生成，参数见 `schema`。`check` 检查时长、格式、峰值、满幅采样、首尾静音和循环接缝差；退出码 0 为通过、2 为指标未通过、1 为错误。实际声音是否合适仍需试听。

## 环境与构建

图像编辑和 BGM 使用同一个本地推理运行时。新增模型目录为 `Models/Flux-3-Image-klein`、`Models/Yue2` 和 `Models/Stable-Audio-3-medium`，文件名见 `src/image_engine.py` 和 `src/music_engine.py`。YuE2 使用 `Models/Yue2/yue2_3b_bf16_local.safetensors`，其中包含 BF16 生成权重、分词器和音频解码器。切换模型时会释放前一个模型，关闭工作室或点击「释放显存」也会释放。

准备 Windows WebView2、Node.js、Rust MSVC 工具链和 Visual Studio C++ Build Tools。用已有 CUDA PyTorch / TorchAudio 的 Python 运行 `src\setup.cmd "C:\path\to\python.exe"`，再运行 `src\build.ps1` 生成桌面 EXE 和音效 CLI。

把模型放在项目目录的上一级 `Models` 文件夹。使用已有的 Comfy Desktop 数据目录运行 `python src\setup_image.py "C:\path\to\Comfy-Desktop"` 可准备本地 `Image Runtime`。所需 MOSS-Image 文件名见 `src/image_engine.py`，准备脚本会从 Comfy 的共享模型目录复制缺失的文件。已有运行时可执行 `python src\setup_image.py --trim` 清理内置 Comfy 的网页资源。

音效使用 [OpenMOSS MOSS-SoundEffect-v2.0 权重](https://huggingface.co/OpenMOSS/MOSS-SoundEffect-v2.0)。图像使用 [MOSS-Image](https://github.com/OpenMOSS/MOSS-Image) 的 ComfyUI 权重。4× 像素化需要与本项目 Pixel4x 架构匹配的训练权重 `Models/pixel4x.pt`。公开仓库提供应用源码，模型权重、运行环境和个人作品由本机准备。第三方组件和模型适用各自的许可。

AI 放大使用上一级的 `Models/Kandinsky-ImageSR-2.0` 和支持 BF16 的 CUDA 显卡。首次配置可在 PowerShell 运行 `& '.\Image Runtime\python\python.exe' -m pip install -r src\requirements-upscale.txt`。放大完成后释放该模型显存。
