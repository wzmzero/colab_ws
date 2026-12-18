export type TaskCategory = 'video_gen' | 'image_gen' | 'video_understand' | 'pipeline';
export type RuntimeBackend = 'comfyui' | 'vlm' | 'diffusers';
export type JobStatus = 'queued' | 'running' | 'completed' | 'failed';

export type PortType = 'MODEL' | 'CONDITIONING' | 'MEDIA' | 'TEXT' | 'LATENT' | 'OUTPUT';

export interface NodePort {
  name: string;
  type: PortType;
}

export type ComfyNodeType =
  | 'checkpoint_loader'
  | 'media_loader'
  | 'vlm_understand'
  | 'prompt_encode'
  | 'sampler'
  | 'vae_decode'
  | 'drive_sink';

export interface WorkflowNode {
  id: string;
  type: ComfyNodeType;
  title: string;
  subtitle: string;
  x: number;
  y: number;
  accent: string;
  inputs: NodePort[];
  outputs: NodePort[];
  params: Record<string, string | number | boolean>;
}

export interface WorkflowEdge {
  id: string;
  fromNode: string;
  fromPort: string;
  toNode: string;
  toPort: string;
  portType: PortType;
}

export interface WorkflowGraph {
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

export interface ModelProfile {
  id: string;
  name: string;
  badge: string;
  category: TaskCategory;
  backend: RuntimeBackend;
  description: string;
  defaultMode: string;
  supportedModes: { id: string; label: string }[];
  supportedQuants: string[];
  defaultQuant: string;
  defaultCheckpointUri: string;
  vramHint: string;
}

export const MODEL_REGISTRY: ModelProfile[] = [
  {
    id: 'minimax-h3',
    name: 'MiniMax H3（默认模板）',
    badge: '音视频联合生成',
    category: 'video_gen',
    backend: 'comfyui',
    description: '33B 多模态音视频 DiT，原生同步输出 24fps 视频与 32kHz 立体声。',
    defaultMode: 'T2V',
    supportedModes: [
      { id: 'T2V', label: '文生音视频' },
      { id: 'I2V', label: '首尾帧 I2V' },
      { id: 'R2V', label: '多模态参考 R2V' },
    ],
    supportedQuants: ['INT8-ConvRot', 'FP8', 'NVFP4', 'GGUF-Q4'],
    defaultQuant: 'INT8-ConvRot',
    defaultCheckpointUri: 'hf://Comfy-Org/MiniMax-H3/split_files/diffusion_models/minimax_h3_int8_convrot.safetensors',
    vramHint: 'L4 24GB / A100',
  },
  {
    id: 'wan-2.2',
    name: 'Wan 2.2 Video',
    badge: '开源视频生成',
    category: 'video_gen',
    backend: 'comfyui',
    description: '高动态镜头与物理一致性开源视频模型，兼容 ComfyUI 原生节点与 LoRA。',
    defaultMode: 'T2V',
    supportedModes: [
      { id: 'T2V', label: '文生视频' },
      { id: 'I2V', label: '图生视频 I2V' },
    ],
    supportedQuants: ['FP8', 'GGUF-Q4', 'BF16'],
    defaultQuant: 'FP8',
    defaultCheckpointUri: 'hf://Comfy-Org/Wan_2.2_ComfyUI_Repackaged/split_files/diffusion_models/wan2.2_t2v_14B_fp8.safetensors',
    vramHint: 'T4 16GB / L4 24GB',
  },
  {
    id: 'ltx-2.5',
    name: 'LTX-2.5 Fast AV',
    badge: '高速轻量音视频',
    category: 'video_gen',
    backend: 'comfyui',
    description: '超快采样速度的轻量音视频扩散模型，适合 Colab 免费 T4 或快速分镜预览。',
    defaultMode: 'T2V',
    supportedModes: [
      { id: 'T2V', label: '快速文生视频' },
      { id: 'I2V', label: '图生视频' },
    ],
    supportedQuants: ['FP8', 'INT8', 'GGUF-Q4'],
    defaultQuant: 'FP8',
    defaultCheckpointUri: 'hf://Lightricks/LTX-2.5/ltx-2.5-fp8.safetensors',
    vramHint: 'T4 16GB 友好',
  },
  {
    id: 'qwen3-vl-understand',
    name: 'Qwen3-VL 视频理解',
    badge: '多模态理解 / 反推',
    category: 'video_understand',
    backend: 'vlm',
    description: '读取 Google Drive 视频/图像，输出镜头脚本、时间轴摘要或直接反推 MiniMax H3 提示词。',
    defaultMode: 'V2T-ReversePrompt',
    supportedModes: [
      { id: 'V2T-ReversePrompt', label: '反推生成提示词' },
      { id: 'V2T-Storyboard', label: '分镜与运镜分析' },
      { id: 'V2T-QA', label: '视频内容问答' },
    ],
    supportedQuants: ['AWQ-4bit', 'INT8', 'BF16'],
    defaultQuant: 'AWQ-4bit',
    defaultCheckpointUri: 'hf://Qwen/Qwen3-VL-8B-Instruct-AWQ',
    vramHint: 'T4 16GB / L4 24GB',
  },
  {
    id: 'minimax-h3-image',
    name: 'MiniMax H3 Image',
    badge: '6步图像生成/编辑',
    category: 'image_gen',
    backend: 'comfyui',
    description: '33B 蒸馏图像模型，支持 6 步直出高分辨率图像与最多 16 张参考图编辑。',
    defaultMode: 'H3-Image',
    supportedModes: [
      { id: 'H3-Image', label: '文生图 (6步)' },
      { id: 'H3-Edit', label: '多图参考编辑' },
    ],
    supportedQuants: ['INT8-ConvRot', 'FP8', 'GGUF-Q4'],
    defaultQuant: 'INT8-ConvRot',
    defaultCheckpointUri: 'hf://Comfy-Org/MiniMax-H3/minimax_h3_image_int8.safetensors',
    vramHint: 'L4 24GB / A100',
  },
  {
    id: 'custom-weight',
    name: '自定义权重 (Drive / HF)',
    badge: '任意模型扩展',
    category: 'video_gen',
    backend: 'comfyui',
    description: '自由指定 Google Drive 或 Hugging Face 上的任意 safetensors / GGUF 权重与推理后端。',
    defaultMode: 'Custom-Comfy',
    supportedModes: [
      { id: 'Custom-Comfy', label: 'ComfyUI 推理' },
      { id: 'Custom-Diffusers', label: 'Diffusers 管道' },
      { id: 'Custom-VLM', label: 'VLM 视频理解' },
    ],
    supportedQuants: ['FP8', 'INT8-ConvRot', 'GGUF-Q4', 'AWQ-4bit', 'BF16'],
    defaultQuant: 'FP8',
    defaultCheckpointUri: 'gdrive://MyDrive/H3_Studio/checkpoints/my_model.safetensors',
    vramHint: '取决于自定义权重',
  },
];

export interface WorkflowDoc {
  id: string;
  ownerId: string;
  name: string;
  modelId?: string;
  taskCategory?: TaskCategory;
  runtimeBackend?: RuntimeBackend;
  mode: string;
  quantization: string;
  driveFolder: string;
  nodesJson: string;
  createdAt: string;
  updatedAt: string;
}

export interface GenerationJobDoc {
  id: string;
  ownerId: string;
  modelId?: string;
  taskCategory?: TaskCategory;
  runtimeBackend?: RuntimeBackend;
  prompt: string;
  mode: string;
  resolution: string;
  aspectRatio: string;
  durationSec: number;
  quantization: string;
  driveFolder: string;
  referenceUri?: string;
  checkpointUri?: string;
  workflowName?: string;
  workflowGraphJson?: string;
  status: JobStatus;
  progress: number;
  statusMessage?: string;
  workerName?: string;
  outputDrivePath?: string;
  resultText?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ColabWorkerDoc {
  id: string;
  ownerId: string;
  name: string;
  gpuType: string;
  vramGb: number;
  driveMounted: boolean;
  drivePath: string;
  status: 'online' | 'busy' | 'offline';
  lastHeartbeat: string;
  createdAt: string;
}

export interface CloudAssetDoc {
  id: string;
  ownerId: string;
  name: string;
  assetType: 'checkpoint' | 'vlm_model' | 'lora' | 'ref_image' | 'ref_video' | 'ref_audio' | 'output';
  source: 'gdrive' | 'huggingface';
  uri: string;
  sizeLabel: string;
  createdAt: string;
}

export const PUBLIC_MODEL_MANIFEST = [
  {
    name: 'MiniMax-H3 DiT (INT8-ConvRot 默认推荐)',
    modelId: 'minimax-h3',
    assetType: 'checkpoint' as const,
    source: 'huggingface' as const,
    uri: 'hf://Comfy-Org/MiniMax-H3/split_files/diffusion_models/minimax_h3_int8_convrot.safetensors',
    sizeLabel: '20.9 GB',
    vramHint: 'L4 24GB / A100',
  },
  {
    name: 'Wan 2.2 14B Video (FP8)',
    modelId: 'wan-2.2',
    assetType: 'checkpoint' as const,
    source: 'huggingface' as const,
    uri: 'hf://Comfy-Org/Wan_2.2_ComfyUI_Repackaged/split_files/diffusion_models/wan2.2_t2v_14B_fp8.safetensors',
    sizeLabel: '14.3 GB',
    vramHint: 'T4 16GB / L4 24GB',
  },
  {
    name: 'LTX-2.5 Fast Audio-Video (FP8)',
    modelId: 'ltx-2.5',
    assetType: 'checkpoint' as const,
    source: 'huggingface' as const,
    uri: 'hf://Lightricks/LTX-2.5/ltx-2.5-fp8.safetensors',
    sizeLabel: '9.6 GB',
    vramHint: 'T4 16GB 高速',
  },
  {
    name: 'Qwen3-VL-8B-Instruct (视频理解 AWQ-4bit)',
    modelId: 'qwen3-vl-understand',
    assetType: 'vlm_model' as const,
    source: 'huggingface' as const,
    uri: 'hf://Qwen/Qwen3-VL-8B-Instruct-AWQ',
    sizeLabel: '5.8 GB',
    vramHint: 'T4 / L4 视频理解',
  },
  {
    name: 'MiniMax-H3-Turbo 加速 LoRA',
    modelId: 'minimax-h3',
    assetType: 'lora' as const,
    source: 'huggingface' as const,
    uri: 'hf://ModelTC/Minimax-H3-Turbo/h3_turbo_lora.safetensors',
    sizeLabel: '1.2 GB',
    vramHint: 'Colab 提速 2.5x',
  },
];

export type CanvasTemplateId =
  | 'minimax-h3'
  | 'wan-2.2'
  | 'ltx-2.5'
  | 'qwen3-vl-understand'
  | 'vlm-to-h3-pipeline';

export function buildTemplateGraph(
  templateId: CanvasTemplateId,
  driveFolder: string
): WorkflowGraph {
  if (templateId === 'qwen3-vl-understand') {
    return {
      nodes: [
        {
          id: 'n_media',
          type: 'media_loader',
          title: 'Drive 视频/媒体加载器',
          subtitle: 'LoadMediaFromDrive',
          x: 40,
          y: 120,
          accent: 'amber',
          inputs: [],
          outputs: [{ name: 'media', type: 'MEDIA' }],
          params: {
            uri: 'gdrive://MyDrive/H3_Studio/refs/sample_clip.mp4',
            sampleFps: 2,
          },
        },
        {
          id: 'n_vlm',
          type: 'vlm_understand',
          title: 'Qwen3-VL 视频理解节点',
          subtitle: 'VLMVideoAnalyzer (AWQ-4bit)',
          x: 356,
          y: 100,
          accent: 'teal',
          inputs: [{ name: 'media', type: 'MEDIA' }],
          outputs: [{ name: 'text', type: 'TEXT' }],
          params: {
            modelId: 'qwen3-vl-understand',
            checkpointUri: 'hf://Qwen/Qwen3-VL-8B-Instruct-AWQ',
            quantization: 'AWQ-4bit',
            instruction: '分析这段视频的镜头运动、主体动作、光影与环境声音，反推一段可直接用于视频模型重绘的详细提示词。',
          },
        },
        {
          id: 'n_drive',
          type: 'drive_sink',
          title: 'Google Drive 归档与回传',
          subtitle: 'SaveAnalysisToDrive',
          x: 688,
          y: 120,
          accent: 'rose',
          inputs: [{ name: 'output', type: 'TEXT' }],
          outputs: [],
          params: {
            driveFolder,
            format: 'markdown + json',
            pushToWebUI: true,
          },
        },
      ],
      edges: [
        { id: 'e1', fromNode: 'n_media', fromPort: 'media', toNode: 'n_vlm', toPort: 'media', portType: 'MEDIA' },
        { id: 'e2', fromNode: 'n_vlm', fromPort: 'text', toNode: 'n_drive', toPort: 'output', portType: 'TEXT' },
      ],
    };
  }

  if (templateId === 'vlm-to-h3-pipeline') {
    return {
      nodes: [
        {
          id: 'n_media',
          type: 'media_loader',
          title: '参考视频 (Drive)',
          subtitle: 'LoadMediaFromDrive',
          x: 24,
          y: 44,
          accent: 'amber',
          inputs: [],
          outputs: [{ name: 'media', type: 'MEDIA' }],
          params: {
            uri: 'gdrive://MyDrive/H3_Studio/refs/reference_shot.mp4',
            sampleFps: 2,
          },
        },
        {
          id: 'n_vlm',
          type: 'vlm_understand',
          title: 'Qwen3-VL 理解反推 Prompt',
          subtitle: 'VLMVideoAnalyzer -> TEXT',
          x: 310,
          y: 36,
          accent: 'teal',
          inputs: [{ name: 'media', type: 'MEDIA' }],
          outputs: [{ name: 'text', type: 'TEXT' }],
          params: {
            modelId: 'qwen3-vl-understand',
            quantization: 'AWQ-4bit',
            autoFreeVram: true,
            instruction: '提取镜头运镜与画面氛围，改写为赛博朋克雨夜风格的 MiniMax H3 音视频提示词。',
          },
        },
        {
          id: 'n_loader',
          type: 'checkpoint_loader',
          title: 'MiniMax H3 权重加载器',
          subtitle: 'LoadCheckpoint (INT8-ConvRot)',
          x: 24,
          y: 268,
          accent: 'violet',
          inputs: [],
          outputs: [{ name: 'model', type: 'MODEL' }],
          params: {
            modelId: 'minimax-h3',
            quantization: 'INT8-ConvRot',
            checkpointUri: 'hf://Comfy-Org/MiniMax-H3/minimax_h3_int8_convrot.safetensors',
            sageAttention: true,
          },
        },
        {
          id: 'n_sampler',
          type: 'sampler',
          title: 'MiniMax H3 音视频采样器',
          subtitle: 'DiTSampler (24fps + Stereo)',
          x: 310,
          y: 256,
          accent: 'emerald',
          inputs: [
            { name: 'model', type: 'MODEL' },
            { name: 'prompt', type: 'TEXT' },
          ],
          outputs: [{ name: 'latent', type: 'LATENT' }],
          params: {
            steps: 20,
            resolution: '768p',
            durationSec: 5,
            aspectRatio: '16:9',
          },
        },
        {
          id: 'n_vae',
          type: 'vae_decode',
          title: '视音频 VAE 解码',
          subtitle: 'AVVAEDecode',
          x: 616,
          y: 90,
          accent: 'sky',
          inputs: [{ name: 'latent', type: 'LATENT' }],
          outputs: [{ name: 'output', type: 'OUTPUT' }],
          params: { fps: 24, audioRate: '32kHz Stereo' },
        },
        {
          id: 'n_drive',
          type: 'drive_sink',
          title: 'Google Drive 归档',
          subtitle: 'SaveToGoogleDrive',
          x: 616,
          y: 280,
          accent: 'rose',
          inputs: [{ name: 'output', type: 'OUTPUT' }],
          outputs: [],
          params: { driveFolder, saveWorkflowJson: true },
        },
      ],
      edges: [
        { id: 'e1', fromNode: 'n_media', fromPort: 'media', toNode: 'n_vlm', toPort: 'media', portType: 'MEDIA' },
        { id: 'e2', fromNode: 'n_vlm', fromPort: 'text', toNode: 'n_sampler', toPort: 'prompt', portType: 'TEXT' },
        { id: 'e3', fromNode: 'n_loader', fromPort: 'model', toNode: 'n_sampler', toPort: 'model', portType: 'MODEL' },
        { id: 'e4', fromNode: 'n_sampler', fromPort: 'latent', toNode: 'n_vae', toPort: 'latent', portType: 'LATENT' },
        { id: 'e5', fromNode: 'n_vae', fromPort: 'output', toNode: 'n_drive', toPort: 'output', portType: 'OUTPUT' },
      ],
    };
  }

  const profile = MODEL_REGISTRY.find((m) => m.id === templateId) || MODEL_REGISTRY[0];
  return {
    nodes: [
      {
        id: 'n_prompt',
        type: 'prompt_encode',
        title: '多模态提示词编码',
        subtitle: `${profile.name} Text Encoder`,
        x: 32,
        y: 44,
        accent: 'cyan',
        inputs: [{ name: 'text_in', type: 'TEXT' }],
        outputs: [{ name: 'cond', type: 'CONDITIONING' }],
        params: {
          prompt:
            '赛博朋克雨夜的东京街头，霓虹灯在水洼中倒映，电影级慢推镜头，伴随细雨滴落声与远处电车环境音。',
          stereoAudio: profile.id !== 'wan-2.2',
        },
      },
      {
        id: 'n_loader',
        type: 'checkpoint_loader',
        title: `${profile.name} 权重加载器`,
        subtitle: `LoadCheckpoint (${profile.defaultQuant})`,
        x: 32,
        y: 266,
        accent: 'violet',
        inputs: [],
        outputs: [{ name: 'model', type: 'MODEL' }],
        params: {
          modelId: profile.id,
          quantization: profile.defaultQuant,
          checkpointUri: profile.defaultCheckpointUri,
          sageAttention: true,
          cpuOffload: true,
        },
      },
      {
        id: 'n_media',
        type: 'media_loader',
        title: '参考素材 (Google Drive)',
        subtitle: 'LoadMediaFromDrive (可选)',
        x: 342,
        y: 44,
        accent: 'amber',
        inputs: [],
        outputs: [{ name: 'media', type: 'MEDIA' }],
        params: {
          uri: 'gdrive://MyDrive/H3_Studio/refs/character_ref.png',
          enabled: false,
        },
      },
      {
        id: 'n_sampler',
        type: 'sampler',
        title: `${profile.name} DiT 采样器`,
        subtitle: 'ComfyUI KSampler / DiT',
        x: 342,
        y: 244,
        accent: 'emerald',
        inputs: [
          { name: 'model', type: 'MODEL' },
          { name: 'cond', type: 'CONDITIONING' },
          { name: 'media', type: 'MEDIA' },
        ],
        outputs: [{ name: 'latent', type: 'LATENT' }],
        params: {
          steps: profile.id === 'ltx-2.5' ? 12 : 20,
          resolution: profile.id === 'ltx-2.5' ? '480p' : '768p',
          durationSec: 5,
          aspectRatio: '16:9',
        },
      },
      {
        id: 'n_vae',
        type: 'vae_decode',
        title: '视音频 VAE 解码',
        subtitle: 'VAEDecode (H.264 + Audio)',
        x: 656,
        y: 96,
        accent: 'sky',
        inputs: [{ name: 'latent', type: 'LATENT' }],
        outputs: [{ name: 'output', type: 'OUTPUT' }],
        params: { fps: 24, tiledDecode: true },
      },
      {
        id: 'n_drive',
        type: 'drive_sink',
        title: 'Google Drive 自动归档',
        subtitle: 'SaveToGoogleDrive',
        x: 656,
        y: 292,
        accent: 'rose',
        inputs: [{ name: 'output', type: 'OUTPUT' }],
        outputs: [],
        params: { driveFolder, saveWorkflowJson: true },
      },
    ],
    edges: [
      { id: 'e1', fromNode: 'n_prompt', fromPort: 'cond', toNode: 'n_sampler', toPort: 'cond', portType: 'CONDITIONING' },
      { id: 'e2', fromNode: 'n_loader', fromPort: 'model', toNode: 'n_sampler', toPort: 'model', portType: 'MODEL' },
      { id: 'e3', fromNode: 'n_media', fromPort: 'media', toNode: 'n_sampler', toPort: 'media', portType: 'MEDIA' },
      { id: 'e4', fromNode: 'n_sampler', fromPort: 'latent', toNode: 'n_vae', toPort: 'latent', portType: 'LATENT' },
      { id: 'e5', fromNode: 'n_vae', fromPort: 'output', toNode: 'n_drive', toPort: 'output', portType: 'OUTPUT' },
    ],
  };
}
