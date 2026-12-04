"""Memory-conscious loading for the pinned MOSS SoundEffect v2 pipeline."""

import json
from itertools import chain

import torch
from moss_soundeffect_v2 import MossSoundEffectPipeline
from moss_soundeffect_v2.diffsynth.models.utils import init_weights_on_device
from moss_soundeffect_v2.diffsynth.pipelines.wan_audio import (
    DAC,
    Qwen3TextEncoder,
    WanAudioModel,
    WanAudioPipeline,
    _convert_hf_dit_state_dict,
)
from safetensors import safe_open


DIT_FP32_PREFIXES = ("condition_embedder.time_embedder.", "condition_embedder.time_proj.")


class CachedWanAudioPipeline(WanAudioPipeline):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self._resident_models = set()

    def load_models_to_device(self, model_names=()):
        if self.vram_management_enabled:
            return super().load_models_to_device(model_names)
        for name in model_names:
            model = getattr(self, name)
            if model is not None and name not in self._resident_models:
                model.to(self.device)
                self._resident_models.add(name)

    def use_stage_offload(self):
        self.vram_management_enabled = True
        self._resident_models.clear()
        self.load_models_to_device(())


def synthesize(model, report, **kwargs):
    try:
        return model(**kwargs)[0]
    except torch.cuda.OutOfMemoryError:
        if model.engine.vram_management_enabled:
            raise

    # Let the failed inference release its tensors before retrying.
    report("显存不足，切换为分阶段加载并重试…")
    model.engine.use_stage_offload()
    return model(**kwargs)[0]


def load_dit(config, weights):
    # Make only the parameters empty; keep the calculated RoPE buffers intact.
    with init_weights_on_device():
        dit = WanAudioModel.from_config(config)
    # The official pipeline evaluates the timestep embedding in FP32.
    with safe_open(str(weights), framework="pt", device="cpu") as checkpoint:
        state = {}
        for name in checkpoint.keys():
            dtype = torch.float32 if name.startswith(DIT_FP32_PREFIXES) else torch.bfloat16
            state[name] = checkpoint.get_tensor(name).to(dtype)
    dit.load_state_dict(_convert_hf_dit_state_dict(state), assign=True)
    return dit.eval().requires_grad_(False)


def load_pipeline(model_dir, report):
    index = json.loads((model_dir / "model_index.json").read_text(encoding="utf-8"))
    scheduler = json.loads((model_dir / "scheduler/scheduler_config.json").read_text(encoding="utf-8"))
    transformer = model_dir / "transformer"
    dit_config = json.loads((transformer / "config.json").read_text(encoding="utf-8"))
    dit_weights = transformer / "diffusion_pytorch_model.bf16-fp32.safetensors"
    if not dit_weights.is_file():
        dit_weights = transformer / "diffusion_pytorch_model.safetensors"
    pipe = CachedWanAudioPipeline(tokenizer_path=str(model_dir / "tokenizer"), flow_shift=scheduler["shift"])

    # The upstream DAC loader copies the checkpoint on CPU, so load it first.
    report("正在加载本地模型 · 音频解码器…")
    pipe.vae = DAC.load(str(model_dir / "vae/vae_128d_48k.pth"))
    report("正在加载本地模型 · DiT…")
    pipe.dit = load_dit(dit_config, dit_weights)
    report("正在加载本地模型 · 文本编码器…")
    pipe.text_encoder = Qwen3TextEncoder(str(model_dir / "text_encoder"))
    pipe.prompter.fetch_models(pipe.text_encoder)
    pipe.audio_latent_dim = dit_config["in_dim"]
    pipe.num_samples_division_factor = pipe.vae.hop_length
    pipe.dit_variant = index["dit_variant"]
    weight_bytes = sum(t.nbytes for t in chain(pipe.parameters(), pipe.buffers()))
    free_bytes, _ = torch.cuda.mem_get_info(pipe.device)
    # Leave room for activations and the DAC decoder workspace.
    pipe.vram_management_enabled = free_bytes < weight_bytes + 3 * 1024**3
    if pipe.vram_management_enabled:
        report("可用显存较少，本次启动将使用分阶段加载…")
    pipe.eval().requires_grad_(False)
    return MossSoundEffectPipeline(pipe, index["sample_rate"], index["max_inference_seconds"])
