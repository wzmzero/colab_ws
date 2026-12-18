export interface ComfyApiNode {
  class_type: string;
  inputs: Record<string, unknown>;
  _meta?: { title?: string };
}

export type ComfyApiWorkflow = Record<string, ComfyApiNode>;

export interface ParsedComfyMapping {
  nodeCount: number;
  promptNodeId?: string;
  promptKey?: string;
  promptValue?: string;
  modelNodeId?: string;
  modelKey?: string;
  modelValue?: string;
  samplerNodeId?: string;
  steps?: number;
  seed?: number;
  latentNodeId?: string;
  width?: number;
  height?: number;
  length?: number;
  mediaNodeId?: string;
  mediaKey?: string;
  mediaValue?: string;
  nodeTypes: string[];
}

export interface BuiltinComfyTemplate {
  id: string;
  name: string;
  badge: string;
  category: 'video_gen' | 'image_gen' | 'video_understand';
  defaultWeight: string;
  description: string;
  workflow: ComfyApiWorkflow;
}

export const BUILTIN_COMFY_TEMPLATES: BuiltinComfyTemplate[] = [
  {
    id: 'minimax-h3',
    name: 'MiniMax H3（默认官方模板）',
    badge: '音视频联合生成',
    category: 'video_gen',
    defaultWeight: 'minimax_h3_int8_convrot.safetensors',
    description: '标准 ComfyUI MiniMax H3 节点流，原生生成 24fps 视频与 32kHz 立体声。',
    workflow: {
      '1': {
        class_type: 'UNETLoader',
        inputs: {
          unet_name: 'minimax_h3_int8_convrot.safetensors',
          weight_dtype: 'default',
        },
        _meta: { title: 'Load MiniMax H3 Diffusion Model' },
      },
      '2': {
        class_type: 'CLIPLoader',
        inputs: {
          clip_name: 'qwen3_vl_nvfp4.safetensors',
          type: 'minimax_h3',
        },
        _meta: { title: 'Load H3 Text Encoder' },
      },
      '3': {
        class_type: 'VAELoader',
        inputs: { vae_name: 'minimax_h3_vae_bundle.safetensors' },
        _meta: { title: 'Load H3 Video + Audio VAE' },
      },
      '4': {
        class_type: 'CLIPTextEncode',
        inputs: {
          text: '霓虹雨夜的东京涩谷街头，电影级慢推镜头，穿透明雨衣的女孩回头微笑，伴随清晰雨滴落伞声与远处电车环境音。',
          clip: ['2', 0],
        },
        _meta: { title: 'Prompt (Video + Stereo Audio)' },
      },
      '5': {
        class_type: 'EmptyMiniMaxH3LatentVideo',
        inputs: { width: 1360, height: 768, length: 121, batch_size: 1 },
        _meta: { title: 'Empty H3 Video Latent' },
      },
      '6': {
        class_type: 'KSampler',
        inputs: {
          model: ['1', 0],
          positive: ['4', 0],
          negative: ['4', 0],
          latent_image: ['5', 0],
          seed: 428819,
          steps: 20,
          cfg: 1.0,
          sampler_name: 'euler',
          scheduler: 'simple',
          denoise: 1.0,
        },
        _meta: { title: 'MiniMax H3 Sampler' },
      },
      '7': {
        class_type: 'VAEDecode',
        inputs: { samples: ['6', 0], vae: ['3', 0] },
        _meta: { title: 'AV VAE Decode' },
      },
      '8': {
        class_type: 'SaveVideo',
        inputs: { images: ['7', 0], filename_prefix: 'minimax_h3/h3_output', fps: 24 },
        _meta: { title: 'Save MP4 + Stereo Audio' },
      },
    },
  },
  {
    id: 'wan-2.2',
    name: 'Wan 2.2 Video (ComfyUI)',
    badge: '开源视频生成',
    category: 'video_gen',
    defaultWeight: 'wan2.2_t2v_14B_fp8.safetensors',
    description: '标准 ComfyUI Wan 2.2 14B FP8 工作流，兼容各类 Wan LoRA 与首尾帧节点。',
    workflow: {
      '1': {
        class_type: 'UNETLoader',
        inputs: { unet_name: 'wan2.2_t2v_14B_fp8.safetensors', weight_dtype: 'fp8_e4m3fn' },
        _meta: { title: 'Load Wan 2.2 UNET' },
      },
      '2': {
        class_type: 'CLIPLoader',
        inputs: { clip_name: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', type: 'wan' },
        _meta: { title: 'Load Wan Text Encoder' },
      },
      '3': {
        class_type: 'VAELoader',
        inputs: { vae_name: 'wan_2.1_vae.safetensors' },
        _meta: { title: 'Load Wan VAE' },
      },
      '4': {
        class_type: 'CLIPTextEncode',
        inputs: {
          text: '无人机航拍云海之上的雪山日出，金色晨光穿透云层，电影质感，自然慢速推进。',
          clip: ['2', 0],
        },
        _meta: { title: 'Positive Prompt' },
      },
      '5': {
        class_type: 'EmptyHunyuanLatentVideo',
        inputs: { width: 1280, height: 720, length: 81, batch_size: 1 },
        _meta: { title: 'Wan Latent Video' },
      },
      '6': {
        class_type: 'KSampler',
        inputs: {
          model: ['1', 0],
          positive: ['4', 0],
          negative: ['4', 0],
          latent_image: ['5', 0],
          seed: 102400,
          steps: 24,
          cfg: 6.0,
          sampler_name: 'uni_pc',
          scheduler: 'simple',
          denoise: 1.0,
        },
        _meta: { title: 'KSampler' },
      },
      '7': {
        class_type: 'VAEDecode',
        inputs: { samples: ['6', 0], vae: ['3', 0] },
        _meta: { title: 'VAE Decode' },
      },
      '8': {
        class_type: 'SaveVideo',
        inputs: { images: ['7', 0], filename_prefix: 'wan22/wan_output', fps: 24 },
        _meta: { title: 'Save Video' },
      },
    },
  },
  {
    id: 'ltx-2.5',
    name: 'LTX-2.5 Fast AV (ComfyUI)',
    badge: '轻量高速生成',
    category: 'video_gen',
    defaultWeight: 'ltx-2.5-fp8.safetensors',
    description: '超快采样速度，适合 Colab T4 / L4 快速预览创意与分镜。',
    workflow: {
      '1': {
        class_type: 'CheckpointLoaderSimple',
        inputs: { ckpt_name: 'ltx-2.5-fp8.safetensors' },
        _meta: { title: 'Load LTX-2.5 Checkpoint' },
      },
      '2': {
        class_type: 'CLIPTextEncode',
        inputs: {
          text: '阳光洒进温暖的木质咖啡馆，拿铁拉花特写镜头，蒸汽缓缓升起，背景轻柔爵士乐。',
          clip: ['1', 1],
        },
        _meta: { title: 'Prompt' },
      },
      '3': {
        class_type: 'EmptyLTXVLatentVideo',
        inputs: { width: 864, height: 480, length: 97, batch_size: 1 },
        _meta: { title: 'LTXV Latent' },
      },
      '4': {
        class_type: 'KSampler',
        inputs: {
          model: ['1', 0],
          positive: ['2', 0],
          negative: ['2', 0],
          latent_image: ['3', 0],
          seed: 778899,
          steps: 12,
          cfg: 3.0,
          sampler_name: 'euler',
          scheduler: 'normal',
          denoise: 1.0,
        },
        _meta: { title: 'LTX Sampler' },
      },
      '5': {
        class_type: 'VAEDecode',
        inputs: { samples: ['4', 0], vae: ['1', 2] },
        _meta: { title: 'VAE Decode' },
      },
      '6': {
        class_type: 'SaveVideo',
        inputs: { images: ['5', 0], filename_prefix: 'ltx25/ltx_output', fps: 24 },
        _meta: { title: 'Save Video' },
      },
    },
  },
  {
    id: 'qwen3-vl-understand',
    name: 'Qwen3-VL 视频理解 (ComfyUI VLM)',
    badge: '视频理解 / 反推提示词',
    category: 'video_understand',
    defaultWeight: 'Qwen3-VL-8B-Instruct-AWQ',
    description: '读取 Google Drive 中的视频，分析运镜与光影并反推可直接用于 MiniMax H3 的提示词。',
    workflow: {
      '1': {
        class_type: 'LoadVideo',
        inputs: { video: '/content/drive/MyDrive/H3_Studio/refs/sample_clip.mp4' },
        _meta: { title: 'Load Video from Drive' },
      },
      '2': {
        class_type: 'QwenVLVideoAnalyze',
        inputs: {
          video: ['1', 0],
          model_name: 'Qwen3-VL-8B-Instruct-AWQ',
          prompt: '请分析该视频的镜头运动、主体动作、光影色彩与音频氛围，并反推一段高质量的 MiniMax H3 音视频生成提示词。',
          sample_fps: 2,
        },
        _meta: { title: 'Qwen3-VL Video Analyzer' },
      },
      '3': {
        class_type: 'SaveText',
        inputs: { text: ['2', 0], filename_prefix: 'analysis/qwen3_vl_report' },
        _meta: { title: 'Save Analysis Markdown' },
      },
    },
  },
];

export const WEIGHT_DOWNLOAD_PRESETS = [
  {
    name: 'MiniMax-H3 DiT (INT8-ConvRot 推荐)',
    folder: 'diffusion_models',
    url: 'https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/split_files/diffusion_models/minimax_h3_int8_convrot.safetensors',
    filename: 'minimax_h3_int8_convrot.safetensors',
    size: '20.9 GB',
    vram: 'L4 24GB / A100',
  },
  {
    name: 'MiniMax-H3 Text Encoder (Qwen3-VL NVFP4)',
    folder: 'text_encoders',
    url: 'https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/split_files/text_encoders/qwen3_vl_nvfp4.safetensors',
    filename: 'qwen3_vl_nvfp4.safetensors',
    size: '15.7 GB',
    vram: '配合 H3 必装',
  },
  {
    name: 'Wan 2.2 14B T2V (FP8)',
    folder: 'diffusion_models',
    url: 'https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/split_files/diffusion_models/wan2.2_t2v_14B_fp8.safetensors',
    filename: 'wan2.2_t2v_14B_fp8.safetensors',
    size: '14.3 GB',
    vram: 'T4 / L4',
  },
  {
    name: 'LTX-2.5 Fast AV (FP8)',
    folder: 'checkpoints',
    url: 'https://huggingface.co/Lightricks/LTX-2.5/resolve/main/ltx-2.5-fp8.safetensors',
    filename: 'ltx-2.5-fp8.safetensors',
    size: '9.6 GB',
    vram: 'T4 16GB 友好',
  },
  {
    name: 'MiniMax-H3-Turbo 加速 LoRA',
    folder: 'loras',
    url: 'https://huggingface.co/ModelTC/Minimax-H3-Turbo/resolve/main/h3_turbo_lora.safetensors',
    filename: 'h3_turbo_lora.safetensors',
    size: '1.2 GB',
    vram: '6-8步加速',
  },
];

export function parseComfyWorkflow(raw: unknown): {
  workflow: ComfyApiWorkflow;
  mapping: ParsedComfyMapping;
} {
  let workflow: ComfyApiWorkflow = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    // Support both ComfyUI API format ({ "1": { class_type, inputs } })
    // and UI export format ({ nodes: [{ id, type, widgets_values }] })
    if (Array.isArray(obj.nodes)) {
      for (const n of obj.nodes as Array<Record<string, unknown>>) {
        const id = String(n.id ?? Object.keys(workflow).length + 1);
        const type = String(n.type || 'UnknownNode');
        const widgets = Array.isArray(n.widgets_values) ? n.widgets_values : [];
        const inputs: Record<string, unknown> = {};
        if (type.includes('CLIPTextEncode') && typeof widgets[0] === 'string') {
          inputs.text = widgets[0];
        } else if (type.includes('UNETLoader') && typeof widgets[0] === 'string') {
          inputs.unet_name = widgets[0];
        } else if (type.includes('CheckpointLoader') && typeof widgets[0] === 'string') {
          inputs.ckpt_name = widgets[0];
        } else if (type.includes('KSampler')) {
          if (typeof widgets[0] === 'number') inputs.seed = widgets[0];
          if (typeof widgets[2] === 'number') inputs.steps = widgets[2];
        } else if (widgets.length > 0) {
          inputs.value = widgets[0];
        }
        workflow[id] = {
          class_type: type,
          inputs,
          _meta: { title: String(n.title || type) },
        };
      }
    } else {
      for (const [k, v] of Object.entries(obj)) {
        if (v && typeof v === 'object' && 'class_type' in (v as Record<string, unknown>)) {
          workflow[k] = v as ComfyApiNode;
        }
      }
    }
  }

  const mapping: ParsedComfyMapping = {
    nodeCount: Object.keys(workflow).length,
    nodeTypes: [],
  };

  for (const [id, node] of Object.entries(workflow)) {
    const ct = node.class_type || '';
    mapping.nodeTypes.push(ct);
    const inp = node.inputs || {};

    if (!mapping.promptNodeId) {
      if (typeof inp.text === 'string') {
        mapping.promptNodeId = id;
        mapping.promptKey = 'text';
        mapping.promptValue = inp.text;
      } else if (typeof inp.prompt === 'string') {
        mapping.promptNodeId = id;
        mapping.promptKey = 'prompt';
        mapping.promptValue = inp.prompt;
      }
    }

    if (!mapping.modelNodeId) {
      for (const key of ['unet_name', 'ckpt_name', 'model_name', 'diffusion_model']) {
        if (typeof inp[key] === 'string') {
          mapping.modelNodeId = id;
          mapping.modelKey = key;
          mapping.modelValue = inp[key] as string;
          break;
        }
      }
    }

    if (!mapping.samplerNodeId && (ct.toLowerCase().includes('sampler') || typeof inp.steps === 'number')) {
      mapping.samplerNodeId = id;
      if (typeof inp.steps === 'number') mapping.steps = inp.steps;
      if (typeof inp.seed === 'number') mapping.seed = inp.seed;
    }

    if (!mapping.latentNodeId && typeof inp.width === 'number' && typeof inp.height === 'number') {
      mapping.latentNodeId = id;
      mapping.width = inp.width;
      mapping.height = inp.height;
      if (typeof inp.length === 'number') mapping.length = inp.length;
    }

    if (!mapping.mediaNodeId) {
      for (const key of ['video', 'image', 'audio']) {
        if (typeof inp[key] === 'string') {
          mapping.mediaNodeId = id;
          mapping.mediaKey = key;
          mapping.mediaValue = inp[key] as string;
          break;
        }
      }
    }
  }

  return { workflow, mapping };
}

export function applyParamsToComfyWorkflow(
  base: ComfyApiWorkflow,
  mapping: ParsedComfyMapping,
  overrides: {
    prompt?: string;
    modelFilename?: string;
    steps?: number;
    seed?: number;
    width?: number;
    height?: number;
    length?: number;
    mediaPath?: string;
  }
): ComfyApiWorkflow {
  const cloned: ComfyApiWorkflow = JSON.parse(JSON.stringify(base));

  if (mapping.promptNodeId && mapping.promptKey && overrides.prompt !== undefined && cloned[mapping.promptNodeId]) {
    cloned[mapping.promptNodeId].inputs[mapping.promptKey] = overrides.prompt;
  }
  if (mapping.modelNodeId && mapping.modelKey && overrides.modelFilename && cloned[mapping.modelNodeId]) {
    cloned[mapping.modelNodeId].inputs[mapping.modelKey] = overrides.modelFilename;
  }
  if (mapping.samplerNodeId && cloned[mapping.samplerNodeId]) {
    if (typeof overrides.steps === 'number') cloned[mapping.samplerNodeId].inputs.steps = overrides.steps;
    if (typeof overrides.seed === 'number') cloned[mapping.samplerNodeId].inputs.seed = overrides.seed;
  }
  if (mapping.latentNodeId && cloned[mapping.latentNodeId]) {
    if (typeof overrides.width === 'number') cloned[mapping.latentNodeId].inputs.width = overrides.width;
    if (typeof overrides.height === 'number') cloned[mapping.latentNodeId].inputs.height = overrides.height;
    if (typeof overrides.length === 'number') cloned[mapping.latentNodeId].inputs.length = overrides.length;
  }
  if (mapping.mediaNodeId && mapping.mediaKey && overrides.mediaPath && cloned[mapping.mediaNodeId]) {
    cloned[mapping.mediaNodeId].inputs[mapping.mediaKey] = overrides.mediaPath;
  }

  return cloned;
}
