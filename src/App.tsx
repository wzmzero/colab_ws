import React, { useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, User } from 'firebase/auth';
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  query,
  Unsubscribe,
  where,
} from 'firebase/firestore';
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CloudDownload,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileJson,
  Film,
  FolderOpen,
  HardDrive,
  Image as ImageIcon,
  Layers,
  LogIn,
  LogOut,
  Monitor,
  Play,
  Sliders,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  Workflow,
  X,
} from 'lucide-react';
import {
  auth,
  db,
  handleFirestoreError,
  OperationType,
  signInWithGooglePopup,
  signOutUser,
} from './firebase';
import {
  applyParamsToComfyWorkflow,
  BUILTIN_COMFY_TEMPLATES,
  ComfyApiWorkflow,
  parseComfyWorkflow,
  WEIGHT_DOWNLOAD_PRESETS,
} from './comfyTemplates';
import {
  buildTemplateGraph,
  CanvasTemplateId,
  CloudAssetDoc,
  ColabWorkerDoc,
  GenerationJobDoc,
  WorkflowDoc,
  WorkflowGraph,
} from './types';
import { NodeCanvas } from './components/NodeCanvas';

type WorkspaceView = 'studio' | 'graph' | 'comfy_live';
type StudioMode = 'T2V' | 'I2V' | 'I2I' | 'R2V' | 'Understand';
type DrawerKind = null | 'weights' | 'workflows' | 'colab';

const ASPECT_PRESETS: Record<string, { w: number; h: number }> = {
  '16:9': { w: 1360, h: 768 },
  '9:16': { w: 768, h: 1360 },
  '1:1': { w: 960, h: 960 },
  '21:9': { w: 1536, h: 640 },
};

const SAMPLE_PREVIEW_VIDEO =
  'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4';

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authFallbackUrl, setAuthFallbackUrl] = useState<string | null>(null);
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>('studio');
  const [drawer, setDrawer] = useState<DrawerKind>(null);
  const [toast, setToast] = useState<string | null>(null);

  // Cloud state
  const [jobs, setJobs] = useState<GenerationJobDoc[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowDoc[]>([]);
  const [workers, setWorkers] = useState<ColabWorkerDoc[]>([]);
  const [assets, setAssets] = useState<CloudAssetDoc[]>([]);

  // Active ComfyUI workflow state (defaults to MiniMax H3)
  const [studioMode, setStudioMode] = useState<StudioMode>('T2V');
  const [activeWorkflowName, setActiveWorkflowName] = useState(BUILTIN_COMFY_TEMPLATES[0].name);
  const [activeModelId, setActiveModelId] = useState(BUILTIN_COMFY_TEMPLATES[0].id);
  const [activeWorkflow, setActiveWorkflow] = useState<ComfyApiWorkflow>(
    BUILTIN_COMFY_TEMPLATES[0].workflow
  );
  const parsed = useMemo(() => parseComfyWorkflow(activeWorkflow), [activeWorkflow]);

  // MiniMax H3-style controls
  const [prompt, setPrompt] = useState(
    '霓虹雨夜的东京涩谷街头，电影级慢推镜头，穿透明雨衣的女孩回头微笑，伴随清晰雨滴落伞声与远处电车环境音。'
  );
  const [selectedWeight, setSelectedWeight] = useState('minimax_h3_int8_convrot.safetensors');
  const [aspectRatio, setAspectRatio] = useState('16:9');
  const [resolution, setResolution] = useState('768p');
  const [durationSec, setDurationSec] = useState(5);
  const [steps, setSteps] = useState(20);
  const [seed, setSeed] = useState(428819);
  const [referenceUri, setReferenceUri] = useState('');
  const [driveFolder, setDriveFolder] = useState('/content/drive/MyDrive/H3_Studio/outputs');
  const [showAdvanced, setShowAdvanced] = useState(false);

  // Graphical NodeCanvas state
  const [canvasTemplateId, setCanvasTemplateId] = useState<CanvasTemplateId>('minimax-h3');
  const [canvasName, setCanvasName] = useState('MiniMax H3 图形工作流');
  const [canvasGraph, setCanvasGraph] = useState<WorkflowGraph>(() =>
    buildTemplateGraph('minimax-h3', '/content/drive/MyDrive/H3_Studio/outputs')
  );
  const [savingCanvas, setSavingCanvas] = useState(false);
  const [queuingCanvas, setQueuingCanvas] = useState(false);

  // Live ComfyUI full embed URL (auto-synced from Colab tunnel or manually entered)
  const [manualComfyUrl, setManualComfyUrl] = useState('');

  // Submission / simulation states
  const [submitting, setSubmitting] = useState(false);
  const [simulating, setSimulating] = useState(false);

  // Weight downloader form
  const [dlUrl, setDlUrl] = useState('');
  const [dlFilename, setDlFilename] = useState('');
  const [dlFolder, setDlFolder] = useState('diffusion_models');
  const [dlSaveToDrive, setDlSaveToDrive] = useState(true);
  const [dlSubmitting, setDlSubmitting] = useState(false);

  // ComfyUI JSON importer
  const [importJsonText, setImportJsonText] = useState('');
  const [importName, setImportName] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Colab token
  const [workerToken, setWorkerToken] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(null), 3500);
  };

  useEffect(() => {
    if (window.self !== window.top) {
      setAuthFallbackUrl(window.location.href);
    }
    let unsubs: Unsubscribe[] = [];

    const stopAuth = onAuthStateChanged(auth, (u) => {
      unsubs.forEach((fn) => fn());
      unsubs = [];
      setUser(u);
      setAuthReady(true);

      if (!u) {
        setJobs([]);
        setWorkflows([]);
        setWorkers([]);
        setAssets([]);
        setWorkerToken('');
        return;
      }

      unsubs.push(
        onSnapshot(
          query(collection(db, 'jobs'), where('ownerId', '==', u.uid)),
          (snap) => {
            setJobs(
              snap.docs
                .map((d) => ({ id: d.id, ...(d.data() as Omit<GenerationJobDoc, 'id'>) }))
                .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            );
          },
          (err) => handleFirestoreError(err, OperationType.LIST, 'jobs')
        )
      );

      unsubs.push(
        onSnapshot(
          query(collection(db, 'workflows'), where('ownerId', '==', u.uid)),
          (snap) => {
            setWorkflows(
              snap.docs
                .map((d) => ({ id: d.id, ...(d.data() as Omit<WorkflowDoc, 'id'>) }))
                .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            );
          },
          (err) => handleFirestoreError(err, OperationType.LIST, 'workflows')
        )
      );

      unsubs.push(
        onSnapshot(
          query(collection(db, 'workers'), where('ownerId', '==', u.uid)),
          (snap) => {
            setWorkers(
              snap.docs
                .map((d) => ({ id: d.id, ...(d.data() as Omit<ColabWorkerDoc, 'id'>) }))
                .sort((a, b) => b.lastHeartbeat.localeCompare(a.lastHeartbeat))
            );
          },
          (err) => handleFirestoreError(err, OperationType.LIST, 'workers')
        )
      );

      unsubs.push(
        onSnapshot(
          query(collection(db, 'assets'), where('ownerId', '==', u.uid)),
          (snap) => {
            setAssets(
              snap.docs
                .map((d) => ({ id: d.id, ...(d.data() as Omit<CloudAssetDoc, 'id'>) }))
                .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            );
          },
          (err) => handleFirestoreError(err, OperationType.LIST, 'assets')
        )
      );
    });

    return () => {
      stopAuth();
      unsubs.forEach((fn) => fn());
    };
  }, []);

  const onlineWorker = workers.find((w) => w.status !== 'offline') as
    | (ColabWorkerDoc & { comfyPublicUrl?: string; installedModelsJson?: string })
    | undefined;

  const activeComfyLiveUrl = manualComfyUrl.trim() || onlineWorker?.comfyPublicUrl || '';

  const availableWeights = useMemo(() => {
    const set = new Set<string>([
      'minimax_h3_int8_convrot.safetensors',
      'minimax_h3_fp8_scaled.safetensors',
      'wan2.2_t2v_14B_fp8.safetensors',
      'ltx-2.5-fp8.safetensors',
      'Qwen3-VL-8B-Instruct-AWQ',
    ]);
    for (const w of workers) {
      const raw = (w as ColabWorkerDoc & { installedModelsJson?: string }).installedModelsJson;
      if (raw) {
        try {
          const parsedModels = JSON.parse(raw);
          if (Array.isArray(parsedModels)) {
            parsedModels.forEach((m) => typeof m === 'string' && set.add(m));
          }
        } catch {
          // ignore
        }
      }
    }
    for (const a of assets) {
      if (a.assetType === 'checkpoint' || a.assetType === 'vlm_model') set.add(a.name);
    }
    if (selectedWeight) set.add(selectedWeight);
    return Array.from(set);
  }, [workers, assets, selectedWeight]);

  const compiledComfyJson = useMemo(() => {
    const dims = ASPECT_PRESETS[aspectRatio] || ASPECT_PRESETS['16:9'];
    const scale = resolution === '480p' ? 0.65 : 1.0;
    const width = Math.round((dims.w * scale) / 16) * 16;
    const height = Math.round((dims.h * scale) / 16) * 16;
    const length = durationSec * 24 + 1;
    return applyParamsToComfyWorkflow(activeWorkflow, parsed.mapping, {
      prompt,
      modelFilename: selectedWeight,
      steps,
      seed,
      width,
      height,
      length,
      mediaPath: referenceUri || undefined,
    });
  }, [
    activeWorkflow,
    parsed.mapping,
    prompt,
    selectedWeight,
    steps,
    seed,
    aspectRatio,
    resolution,
    durationSec,
    referenceUri,
  ]);

  const ensureSignedIn = async (): Promise<User | null> => {
    if (auth.currentUser) return auth.currentUser;
    try {
      const signedIn = await signInWithGooglePopup();
      if (signedIn) showToast(`已登录：${signedIn.displayName || signedIn.email}`);
      return signedIn;
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code || '';
      if (
        [
          'auth/popup-blocked',
          'auth/popup-closed-by-user',
          'auth/cancelled-popup-request',
          'auth/unauthorized-domain',
        ].includes(code)
      ) {
        setAuthFallbackUrl(window.location.href);
        showToast('请在新标签页打开完成 Google 登录');
      } else {
        showToast('登录失败，请稍后重试');
      }
      return null;
    }
  };

  const applyBuiltinTemplate = (tplId: string) => {
    const tpl = BUILTIN_COMFY_TEMPLATES.find((t) => t.id === tplId) || BUILTIN_COMFY_TEMPLATES[0];
    setActiveWorkflowName(tpl.name);
    setActiveModelId(tpl.id);
    setActiveWorkflow(tpl.workflow);
    setSelectedWeight(tpl.defaultWeight);
    const info = parseComfyWorkflow(tpl.workflow).mapping;
    if (info.promptValue) setPrompt(info.promptValue);
    if (info.steps) setSteps(info.steps);
    if (info.seed) setSeed(info.seed);
    if (tpl.category === 'video_understand') {
      setStudioMode('Understand');
      if (info.mediaValue) setReferenceUri(info.mediaValue);
    } else if (studioMode === 'Understand') {
      setStudioMode('T2V');
    }
    showToast(`已切换工作流模板：${tpl.name}`);
  };

  const handleImportComfyJson = async (saveToCloud: boolean) => {
    if (!importJsonText.trim()) {
      showToast('请先上传或粘贴标准 ComfyUI JSON');
      return;
    }
    try {
      const raw = JSON.parse(importJsonText);
      const { workflow, mapping } = parseComfyWorkflow(raw);
      if (mapping.nodeCount === 0) {
        showToast('未识别到有效的 ComfyUI 节点');
        return;
      }
      const name = importName.trim() || `导入工作流 (${mapping.nodeCount} 节点)`;
      setActiveWorkflowName(name);
      setActiveModelId('custom-comfy');
      setActiveWorkflow(workflow);
      if (mapping.promptValue) setPrompt(mapping.promptValue);
      if (mapping.modelValue) setSelectedWeight(mapping.modelValue);
      if (mapping.steps) setSteps(mapping.steps);
      if (mapping.seed) setSeed(mapping.seed);
      if (mapping.mediaValue) setReferenceUri(mapping.mediaValue);

      if (saveToCloud) {
        const u = await ensureSignedIn();
        if (u) {
          const now = new Date().toISOString();
          await addDoc(collection(db, 'workflows'), {
            ownerId: u.uid,
            name: name.slice(0, 120),
            modelId: 'custom-comfy',
            taskCategory: 'video_gen',
            runtimeBackend: 'comfyui',
            mode: 'ComfyUI-Import',
            quantization: selectedWeight.slice(0, 48) || 'custom',
            driveFolder,
            nodesJson: JSON.stringify(workflow).slice(0, 60000),
            createdAt: now,
            updatedAt: now,
          });
        }
      }
      setDrawer(null);
      showToast(`已导入真实 ComfyUI 工作流（${mapping.nodeCount} 个节点）`);
    } catch {
      showToast('JSON 格式有误，请检查是否为 ComfyUI 导出的 .json 文件');
    }
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportName(file.name.replace(/\.json$/i, ''));
    const reader = new FileReader();
    reader.onload = () => setImportJsonText(String(reader.result || ''));
    reader.readAsText(file);
  };

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim()) {
      showToast('请输入创意描述或视频理解指令');
      return;
    }
    const u = await ensureSignedIn();
    if (!u) return;

    setSubmitting(true);
    try {
      const now = new Date().toISOString();
      const isUnderstand = studioMode === 'Understand' || activeModelId === 'qwen3-vl-understand';
      const isImage = studioMode === 'I2I';
      await addDoc(collection(db, 'jobs'), {
        ownerId: u.uid,
        jobType: 'comfyui_prompt',
        modelId: activeModelId,
        taskCategory: isUnderstand ? 'video_understand' : isImage ? 'image_gen' : 'video_gen',
        runtimeBackend: isUnderstand ? 'vlm' : 'comfyui',
        prompt: prompt.trim().slice(0, 2500),
        mode: studioMode,
        resolution,
        aspectRatio,
        durationSec: isUnderstand || isImage ? 0 : durationSec,
        quantization: selectedWeight.slice(0, 48),
        driveFolder: driveFolder.trim() || '/content/drive/MyDrive/H3_Studio/outputs',
        referenceUri: referenceUri.trim().slice(0, 500),
        checkpointUri: selectedWeight.slice(0, 500),
        workflowName: activeWorkflowName.slice(0, 120),
        workflowGraphJson: JSON.stringify(compiledComfyJson).slice(0, 60000),
        status: 'queued',
        progress: 0,
        statusMessage: '已生成标准 ComfyUI API JSON，等待 Colab 原版 ComfyUI 后端拉取执行...',
        workerName: '',
        outputDrivePath: '',
        resultText: '',
        previewMediaUrl: '',
        previewMediaType: '',
        createdAt: now,
        updatedAt: now,
      });
      showToast('已提交至云端队列，将直接发往 Colab 原版 ComfyUI 后端');
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'jobs');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveCanvasWorkflow = async () => {
    const u = await ensureSignedIn();
    if (!u) return;
    setSavingCanvas(true);
    try {
      const now = new Date().toISOString();
      await addDoc(collection(db, 'workflows'), {
        ownerId: u.uid,
        name: canvasName.trim().slice(0, 120) || '图形工作流',
        modelId: canvasTemplateId,
        taskCategory:
          canvasTemplateId === 'qwen3-vl-understand'
            ? 'video_understand'
            : canvasTemplateId === 'vlm-to-h3-pipeline'
            ? 'pipeline'
            : 'video_gen',
        runtimeBackend: 'comfyui',
        mode: 'Graph-DAG',
        quantization: selectedWeight.slice(0, 48),
        driveFolder,
        nodesJson: JSON.stringify(canvasGraph).slice(0, 60000),
        createdAt: now,
        updatedAt: now,
      });
      showToast('图形工作流已保存到云端');
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'workflows');
    } finally {
      setSavingCanvas(false);
    }
  };

  const handleQueueCanvas = async () => {
    const u = await ensureSignedIn();
    if (!u) return;
    setQueuingCanvas(true);
    try {
      const now = new Date().toISOString();
      const hasVlm = canvasGraph.nodes.some((n) => n.type === 'vlm_understand');
      const hasSampler = canvasGraph.nodes.some((n) => n.type === 'sampler');
      const taskCategory =
        hasVlm && hasSampler ? 'pipeline' : hasVlm ? 'video_understand' : 'video_gen';
      const promptNode = canvasGraph.nodes.find((n) => n.type === 'prompt_encode');
      const vlmNode = canvasGraph.nodes.find((n) => n.type === 'vlm_understand');
      const loaderNode = canvasGraph.nodes.find((n) => n.type === 'checkpoint_loader');

      await addDoc(collection(db, 'jobs'), {
        ownerId: u.uid,
        jobType: 'comfyui_prompt',
        modelId: String(loaderNode?.params.modelId || canvasTemplateId).slice(0, 80),
        taskCategory,
        runtimeBackend: 'comfyui',
        prompt: String(
          promptNode?.params.prompt || vlmNode?.params.instruction || canvasName
        ).slice(0, 2500),
        mode: 'Comfy-Graph',
        resolution: '768p',
        aspectRatio: '16:9',
        durationSec: hasSampler ? 5 : 0,
        quantization: String(loaderNode?.params.quantization || selectedWeight).slice(0, 48),
        driveFolder,
        workflowName: canvasName.slice(0, 120),
        workflowGraphJson: JSON.stringify(compiledComfyJson).slice(0, 60000),
        status: 'queued',
        progress: 0,
        statusMessage: `图形工作流 (${canvasGraph.nodes.length} 节点 / ${canvasGraph.edges.length} 连线) 已提交至队列`,
        workerName: '',
        outputDrivePath: '',
        resultText: '',
        previewMediaUrl: '',
        previewMediaType: '',
        createdAt: now,
        updatedAt: now,
      });
      showToast('图形工作流已提交执行，已切换回画廊查看视频预览');
      setWorkspaceView('studio');
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'jobs');
    } finally {
      setQueuingCanvas(false);
    }
  };

  const handleDispatchWeightDownload = async (
    url: string,
    filename: string,
    folder: string,
    saveToDrive: boolean
  ) => {
    if (!url.trim()) {
      showToast('请填写 Hugging Face 或权重直链 URL');
      return;
    }
    const u = await ensureSignedIn();
    if (!u) return;
    setDlSubmitting(true);
    try {
      const finalName =
        filename.trim() || url.split('/').pop()?.split('?')[0] || 'custom_weight.safetensors';
      const now = new Date().toISOString();
      await addDoc(collection(db, 'jobs'), {
        ownerId: u.uid,
        jobType: 'download_weight',
        modelId: 'weight-downloader',
        taskCategory: 'video_gen',
        runtimeBackend: 'comfyui',
        prompt: `下载自定义权重：${finalName}`,
        mode: 'Weight-Download',
        resolution: 'n/a',
        aspectRatio: 'n/a',
        durationSec: 0,
        quantization: folder.slice(0, 48),
        driveFolder: saveToDrive
          ? `/content/drive/MyDrive/H3_Studio/models/${folder}`
          : `/content/ComfyUI/models/${folder}`,
        checkpointUri: url.trim().slice(0, 500),
        targetModelFolder: folder.slice(0, 64),
        saveToDrive,
        workflowName: finalName.slice(0, 120),
        status: 'queued',
        progress: 0,
        statusMessage: `等待 Colab 节点下载 ${finalName} 至 ${saveToDrive ? 'Google Drive' : 'Colab 本地盘'}...`,
        workerName: '',
        outputDrivePath: '',
        resultText: '',
        previewMediaUrl: '',
        previewMediaType: '',
        createdAt: now,
        updatedAt: now,
      });
      await addDoc(collection(db, 'assets'), {
        ownerId: u.uid,
        name: finalName.slice(0, 140),
        assetType: folder === 'loras' ? 'lora' : 'checkpoint',
        source: saveToDrive ? 'gdrive' : 'huggingface',
        uri: url.trim().slice(0, 400),
        sizeLabel: folder,
        createdAt: now,
      });
      setSelectedWeight(finalName);
      setDlUrl('');
      setDlFilename('');
      showToast(`已下发权重下载任务：${finalName}`);
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'jobs');
    } finally {
      setDlSubmitting(false);
    }
  };

  const handleSimulateComfyBridge = async () => {
    const u = await ensureSignedIn();
    if (!u) return;
    setSimulating(true);
    try {
      const idToken = await u.getIdToken();
      await fetch('/api/worker/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({
          workerId: 'colab_comfy_l4',
          name: 'Colab L4 原版 ComfyUI 后端',
          gpuType: 'NVIDIA L4',
          vramGb: 24,
          driveMounted: true,
          drivePath: '/content/drive/MyDrive/H3_Studio',
          comfyConnected: true,
          installedModelsJson: JSON.stringify([
            'minimax_h3_int8_convrot.safetensors',
            'minimax_h3_fp8_scaled.safetensors',
            'wan2.2_t2v_14B_fp8.safetensors',
            'ltx-2.5-fp8.safetensors',
            'Qwen3-VL-8B-Instruct-AWQ',
          ]),
          status: 'busy',
        }),
      });

      const pollRes = await fetch('/api/worker/poll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ workerName: 'Colab L4 原版 ComfyUI 后端' }),
      });
      const pollData = await pollRes.json();
      if (!pollData.job) {
        showToast('队列为空，请先提交一个生成或权重下载任务');
        return;
      }

      const job = pollData.job as GenerationJobDoc & { jobType?: string; targetModelFolder?: string };
      const isDownload = job.jobType === 'download_weight';
      const isUnderstand = job.taskCategory === 'video_understand';

      const stages = isDownload
        ? [
            { progress: 45, msg: `aria2c 高速下载至 Google Drive models/${job.targetModelFolder || 'diffusion_models'}...` },
            { progress: 85, msg: '校验完成，正在刷新 ComfyUI /object_info 模型清单...' },
          ]
        : isUnderstand
        ? [
            { progress: 45, msg: 'ComfyUI LoadVideo 读取 Drive 视频，运行 QwenVLVideoAnalyze...' },
            { progress: 85, msg: '视频理解推理完成，正在写入报告并回传网页...' },
          ]
        : [
            { progress: 30, msg: `POST 127.0.0.1:8188/prompt 成功 · 加载权重 ${job.checkpointUri || 'minimax_h3'}` },
            { progress: 65, msg: 'ComfyUI KSampler 去噪中 (Step 14/20 · SageAttention 已启用)...' },
            { progress: 90, msg: 'VAEDecode 完成 · 正在归档至 Google Drive 并上传在线预览视频...' },
          ];

      for (const s of stages) {
        await new Promise((r) => setTimeout(r, 800));
        await fetch(`/api/worker/jobs/${job.id}/update`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
          body: JSON.stringify({ status: 'running', progress: s.progress, statusMessage: s.msg }),
        });
      }

      await new Promise((r) => setTimeout(r, 500));
      const outPath = isDownload
        ? `${job.driveFolder}/${job.workflowName}`
        : isUnderstand
        ? `${job.driveFolder}/analysis_${job.id.slice(0, 6)}.md`
        : `${job.driveFolder}/${job.modelId || 'comfy'}_${job.id.slice(0, 6)}.mp4`;

      const analysisText = isUnderstand
        ? '【镜头与画面理解】低角度缓慢推镜，雨夜霓虹冷暖对比强烈，浅景深突出主体眼神。\n【反推 MiniMax H3 提示词】\n电影级 35mm 镜头缓慢推近，赛博雨夜街头，霓虹灯光在水洼中流动反射，穿透明雨衣的女孩回头微笑，伴随真实雨滴声与远处电车环境音。'
        : '';

      await fetch(`/api/worker/jobs/${job.id}/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({
          status: 'completed',
          progress: 100,
          statusMessage: isDownload
            ? '权重已下载就绪，可直接在下拉框选用'
            : 'ComfyUI 渲染完成，已归档至 Google Drive 并生成在线预览',
          outputDrivePath: outPath,
          resultText: analysisText,
          previewMediaUrl: !isDownload && !isUnderstand ? SAMPLE_PREVIEW_VIDEO : '',
          previewMediaType: !isDownload && !isUnderstand ? 'video' : '',
        }),
      });

      await fetch('/api/worker/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({
          workerId: 'colab_comfy_l4',
          name: 'Colab L4 原版 ComfyUI 后端',
          gpuType: 'NVIDIA L4',
          vramGb: 24,
          driveMounted: true,
          drivePath: '/content/drive/MyDrive/H3_Studio',
          comfyConnected: true,
          status: 'online',
        }),
      });

      showToast(isDownload ? `权重下载完成：${outPath}` : '渲染完成！右侧画廊可直接播放预览视频');
    } catch {
      showToast('桥接测试失败，请稍后重试');
    } finally {
      setSimulating(false);
    }
  };

  const handleGenerateToken = async () => {
    const u = await ensureSignedIn();
    if (!u) return;
    const t = await u.getIdToken(true);
    setWorkerToken(t);
    showToast('已生成 Colab 连接 Token');
  };

  const downloadJsonFile = (filename: string, content: string) => {
    const blob = new Blob([content], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const copyText = async (key: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  const studioOrigin = typeof window !== 'undefined' ? window.location.origin : '';

  return (
    <div className="flex min-h-screen flex-col bg-[#07090E] text-slate-100">
      {/* Top Bar: 3 Seamless Workspaces + Actions */}
      <header className="sticky top-0 z-30 border-b border-white/[0.07] bg-[#090B12]/90 backdrop-blur-xl">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-cyan-400 via-sky-500 to-indigo-500 text-slate-950 shadow-lg shadow-cyan-500/25">
              <Sparkles className="h-5 w-5" />
            </div>
            <span className="text-base font-bold tracking-tight text-white">H3 Cloud Studio</span>
          </div>

          {/* 3-Mode Workspace Switcher */}
          <nav className="flex items-center gap-1 rounded-full border border-white/[0.08] bg-[#0F131D] p-1">
            {(
              [
                { id: 'studio' as WorkspaceView, label: '海螺创作台', icon: Film },
                { id: 'graph' as WorkspaceView, label: '图形工作流', icon: Workflow },
                { id: 'comfy_live' as WorkspaceView, label: '原版 ComfyUI (Colab 直连)', icon: Monitor },
              ] as const
            ).map((v) => {
              const Icon = v.icon;
              return (
                <button
                  key={v.id}
                  onClick={() => setWorkspaceView(v.id)}
                  className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
                    workspaceView === v.id
                      ? 'bg-white text-slate-950 shadow'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {v.label}
                </button>
              );
            })}
          </nav>

          {/* Right Action Pills */}
          <div className="flex items-center gap-2">
            <button
              onClick={() => setDrawer('workflows')}
              className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/[0.09]"
            >
              <FileJson className="h-3.5 w-3.5 text-cyan-400" />
              <span className="hidden xl:inline">导入 ComfyUI JSON</span>
            </button>
            <button
              onClick={() => setDrawer('weights')}
              className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/[0.09]"
            >
              <CloudDownload className="h-3.5 w-3.5 text-violet-400" />
              <span className="hidden xl:inline">权重下载</span>
            </button>
            <button
              onClick={() => setDrawer('colab')}
              className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/[0.09]"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  onlineWorker ? 'bg-emerald-400 shadow-[0_0_8px_#34d399]' : 'bg-slate-500'
                }`}
              />
              <span className="hidden sm:inline">
                {onlineWorker ? `${onlineWorker.gpuType} 在线` : '连接 Colab'}
              </span>
            </button>

            {authReady && user ? (
              <div className="flex items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.04] py-1 pl-1.5 pr-2.5">
                {user.photoURL ? (
                  <img src={user.photoURL} alt="User" className="h-6 w-6 rounded-full" />
                ) : (
                  <div className="flex h-6 w-6 items-center justify-center rounded-full bg-cyan-500/20 text-[11px] font-bold text-cyan-300">
                    {(user.displayName || user.email || 'U')[0].toUpperCase()}
                  </div>
                )}
                <button onClick={signOutUser} title="退出登录" className="text-slate-400 hover:text-white">
                  <LogOut className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : (
              <button
                onClick={ensureSignedIn}
                className="inline-flex items-center gap-1.5 rounded-full bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-slate-200"
              >
                <LogIn className="h-3.5 w-3.5" />
                Sign in with Google
              </button>
            )}
          </div>
        </div>
      </header>

      {authFallbackUrl && !user && (
        <div className="border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-center text-xs text-amber-200">
          请在新标签页打开以完成 Google 登录：
          <a
            href={authFallbackUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="ml-2 inline-flex items-center gap-1 font-semibold underline"
          >
            Open in Browser to Sign In <ExternalLink className="h-3 w-3" />
          </a>
        </div>
      )}

      {toast && (
        <div className="fixed bottom-5 right-5 z-50 rounded-xl border border-cyan-500/40 bg-[#111624]/95 px-4 py-2.5 text-xs font-medium text-cyan-200 shadow-2xl backdrop-blur">
          {toast}
        </div>
      )}

      {/* VIEW 1: MINIMAX H3 / HAILUO-STYLE CREATION STUDIO + VIDEO PREVIEW GALLERY */}
      {workspaceView === 'studio' && (
        <div className="mx-auto grid w-full max-w-[1600px] flex-1 grid-cols-1 lg:grid-cols-12">
          <aside className="border-r border-white/[0.07] bg-[#0B0E16] p-5 lg:col-span-4">
            <form onSubmit={handleGenerate} className="space-y-4">
              {/* Mode Pills including I2I 图生图 */}
              <div className="grid grid-cols-5 gap-1 rounded-xl border border-white/[0.08] bg-[#121622] p-1">
                {(
                  [
                    { id: 'T2V', label: '文生视频' },
                    { id: 'I2V', label: '图生视频' },
                    { id: 'I2I', label: '图生图' },
                    { id: 'R2V', label: '多模态' },
                    { id: 'Understand', label: '视频理解' },
                  ] as const
                ).map((m) => (
                  <button
                    type="button"
                    key={m.id}
                    onClick={() => {
                      setStudioMode(m.id);
                      if (m.id === 'Understand' && activeModelId !== 'qwen3-vl-understand') {
                        applyBuiltinTemplate('qwen3-vl-understand');
                      } else if (m.id !== 'Understand' && activeModelId === 'qwen3-vl-understand') {
                        applyBuiltinTemplate('minimax-h3');
                      }
                    }}
                    className={`rounded-lg py-1.5 text-[11px] font-medium transition ${
                      studioMode === m.id
                        ? 'bg-cyan-500/20 text-cyan-200 ring-1 ring-cyan-500/40'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              {/* Active ComfyUI Workflow & Weight Selector */}
              <div className="rounded-2xl border border-white/[0.08] bg-[#121622] p-3.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-slate-400">当前 ComfyUI 工作流</span>
                  <button
                    type="button"
                    onClick={() => setDrawer('workflows')}
                    className="text-[11px] font-medium text-cyan-400 hover:text-cyan-300"
                  >
                    切换 / 导入 JSON →
                  </button>
                </div>
                <div className="mt-1.5 flex items-center justify-between gap-2">
                  <div className="truncate text-sm font-semibold text-white">{activeWorkflowName}</div>
                  <span className="shrink-0 rounded-md bg-cyan-500/15 px-2 py-0.5 font-mono text-[10px] text-cyan-300">
                    {parsed.mapping.nodeCount} 节点
                  </span>
                </div>
                <div className="mt-3 flex items-center gap-2">
                  <select
                    value={selectedWeight}
                    onChange={(e) => setSelectedWeight(e.target.value)}
                    className="w-full rounded-xl border border-white/[0.08] bg-[#090C14] px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-cyan-500"
                  >
                    {availableWeights.map((w) => (
                      <option key={w} value={w}>
                        {w}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => setDrawer('weights')}
                    title="下载新权重到 Colab / Drive"
                    className="shrink-0 rounded-xl border border-white/[0.08] bg-[#090C14] p-2 text-violet-300 hover:border-violet-400/50"
                  >
                    <CloudDownload className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {/* Reference Slot for I2V / I2I / R2V / Understand */}
              {studioMode !== 'T2V' && (
                <div className="rounded-2xl border border-dashed border-white/[0.15] bg-[#101420] p-3.5">
                  <div className="flex items-center gap-2 text-xs font-medium text-slate-200">
                    {studioMode === 'Understand' ? (
                      <Eye className="h-4 w-4 text-teal-400" />
                    ) : (
                      <ImageIcon className="h-4 w-4 text-amber-400" />
                    )}
                    {studioMode === 'I2I'
                      ? '输入原图路径（图生图 Google Drive 路径）'
                      : studioMode === 'I2V'
                      ? '首帧 / 尾帧参考图 (Google Drive 路径)'
                      : studioMode === 'R2V'
                      ? '多模态参考素材（图/视频/音频 Drive 路径）'
                      : '待理解视频路径 (Google Drive)'}
                  </div>
                  <input
                    type="text"
                    value={referenceUri}
                    onChange={(e) => setReferenceUri(e.target.value)}
                    placeholder="/content/drive/MyDrive/H3_Studio/refs/input.png"
                    className="mt-2 w-full rounded-xl border border-white/[0.08] bg-[#090C14] px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-cyan-500"
                  />
                </div>
              )}

              {/* Prompt Box */}
              <div className="rounded-2xl border border-white/[0.09] bg-[#121622] p-3.5 focus-within:border-cyan-500/60">
                <div className="mb-1.5 flex items-center justify-between text-[11px] text-slate-400">
                  <span>
                    {studioMode === 'Understand'
                      ? '视频理解 / 提示词反推要求'
                      : '创意描述（画面、镜头运动、原生立体声音效）'}
                  </span>
                  <span className="font-mono text-[10px]">{prompt.length}/2500</span>
                </div>
                <textarea
                  rows={4}
                  maxLength={2500}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  className="w-full resize-none bg-transparent text-sm leading-relaxed text-slate-100 outline-none placeholder:text-slate-500"
                />
              </div>

              {/* Aspect Ratio / Resolution / Duration */}
              {studioMode !== 'Understand' && (
                <div className="space-y-3 rounded-2xl border border-white/[0.08] bg-[#121622] p-3.5">
                  <div className="grid grid-cols-4 gap-1.5">
                    {Object.keys(ASPECT_PRESETS).map((ar) => (
                      <button
                        type="button"
                        key={ar}
                        onClick={() => setAspectRatio(ar)}
                        className={`rounded-lg py-1.5 text-xs font-medium transition ${
                          aspectRatio === ar
                            ? 'bg-white text-slate-950'
                            : 'bg-[#090C14] text-slate-400 hover:text-white'
                        }`}
                      >
                        {ar}
                      </button>
                    ))}
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="grid grid-cols-2 gap-1.5">
                      {['768p', '480p'].map((res) => (
                        <button
                          type="button"
                          key={res}
                          onClick={() => setResolution(res)}
                          className={`rounded-lg py-1.5 text-xs font-medium ${
                            resolution === res
                              ? 'bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-500/40'
                              : 'bg-[#090C14] text-slate-400'
                          }`}
                        >
                          {res}
                        </button>
                      ))}
                    </div>
                    {studioMode !== 'I2I' && (
                      <div className="grid grid-cols-3 gap-1.5">
                        {[5, 10, 15].map((sec) => (
                          <button
                            type="button"
                            key={sec}
                            onClick={() => setDurationSec(sec)}
                            className={`rounded-lg py-1.5 text-xs font-medium ${
                              durationSec === sec
                                ? 'bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-500/40'
                                : 'bg-[#090C14] text-slate-400'
                            }`}
                          >
                            {sec}s
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Collapsible ComfyUI Params */}
              <div className="rounded-2xl border border-white/[0.08] bg-[#121622]">
                <button
                  type="button"
                  onClick={() => setShowAdvanced(!showAdvanced)}
                  className="flex w-full items-center justify-between px-3.5 py-2.5 text-xs font-medium text-slate-300"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Sliders className="h-3.5 w-3.5 text-cyan-400" />
                    ComfyUI 底层参数 & JSON 预览
                  </span>
                  {showAdvanced ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                </button>
                {showAdvanced && (
                  <div className="space-y-2.5 border-t border-white/[0.06] p-3.5 text-xs">
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="number"
                        value={steps}
                        onChange={(e) => setSteps(Number(e.target.value))}
                        placeholder="Steps"
                        className="rounded-lg border border-white/[0.08] bg-[#090C14] px-2.5 py-1.5 font-mono text-xs"
                      />
                      <input
                        type="number"
                        value={seed}
                        onChange={(e) => setSeed(Number(e.target.value))}
                        placeholder="Seed"
                        className="rounded-lg border border-white/[0.08] bg-[#090C14] px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                    <div className="flex items-center gap-2 rounded-lg border border-white/[0.08] bg-[#090C14] px-2.5 py-1.5">
                      <FolderOpen className="h-3.5 w-3.5 text-amber-400" />
                      <input
                        type="text"
                        value={driveFolder}
                        onChange={(e) => setDriveFolder(e.target.value)}
                        className="w-full bg-transparent font-mono text-[11px] outline-none"
                      />
                    </div>
                    <pre className="max-h-32 overflow-auto rounded-lg border border-white/[0.06] bg-[#07090E] p-2 font-mono text-[10px] text-slate-300">
                      {JSON.stringify(compiledComfyJson, null, 2)}
                    </pre>
                  </div>
                )}
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="flex w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-cyan-400 via-sky-400 to-indigo-500 py-3.5 text-sm font-bold text-slate-950 shadow-xl shadow-cyan-500/20 hover:brightness-110 disabled:opacity-50"
              >
                <Sparkles className="h-4 w-4" />
                {submitting ? '提交中...' : studioMode === 'Understand' ? '开始视频理解' : '立即生成'}
              </button>
            </form>
          </aside>

          {/* RIGHT VIDEO PREVIEW GALLERY */}
          <section className="flex flex-col p-5 lg:col-span-8">
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-white">作品预览画廊与 ComfyUI 队列</h2>
                <p className="text-xs text-slate-400">
                  支持渲染完成后直接在网页内播放输出视频 / 预览图像，同时自动备份到 Google Drive
                </p>
              </div>
              <button
                type="button"
                onClick={handleSimulateComfyBridge}
                disabled={simulating}
                className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5" />
                {simulating ? '桥接执行中...' : '测试 ComfyUI 桥接与视频预览'}
              </button>
            </div>

            {!user ? (
              <div className="flex flex-1 flex-col items-center justify-center rounded-3xl border border-dashed border-white/[0.1] bg-[#0B0E16]/60 p-12 text-center">
                <Film className="h-10 w-10 text-cyan-400/80" />
                <h3 className="mt-4 text-base font-semibold text-white">
                  支持海螺极简创作 + 图形节点工作流 + 原版 ComfyUI 直连
                </h3>
                <p className="mt-2 max-w-lg text-xs leading-relaxed text-slate-400">
                  点击左侧「立即生成」自动登录 Google 账号后，可体验在线视频预览播放器；上方可随时切换到「图形工作流」拖拽组合节点，或切换到「原版 ComfyUI」直连 Colab 完整版界面。
                </p>
              </div>
            ) : jobs.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center rounded-3xl border border-dashed border-white/[0.1] bg-[#0B0E16]/60 p-12 text-center">
                <Sparkles className="h-10 w-10 text-cyan-400/70" />
                <p className="mt-3 text-sm font-medium text-slate-200">暂无输出作品</p>
                <p className="mt-1 text-xs text-slate-400">
                  在左侧点击「立即生成」，再点击右上角「测试 ComfyUI 桥接与视频预览」即可在卡片中直接播放预览视频
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
                {jobs.map((job) => {
                  const extJob = job as GenerationJobDoc & {
                    jobType?: string;
                    previewMediaUrl?: string;
                    previewMediaType?: string;
                  };
                  const isDownload = extJob.jobType === 'download_weight';
                  return (
                    <div
                      key={job.id}
                      className="flex flex-col justify-between overflow-hidden rounded-2xl border border-white/[0.08] bg-[#10141F]"
                    >
                      {/* Video / Image Inline Preview Player */}
                      {extJob.previewMediaUrl && extJob.previewMediaType === 'video' && (
                        <div className="relative aspect-video w-full bg-black">
                          <video
                            src={extJob.previewMediaUrl}
                            controls
                            playsInline
                            className="h-full w-full object-contain"
                          />
                        </div>
                      )}
                      {extJob.previewMediaUrl && extJob.previewMediaType === 'image' && (
                        <div className="relative aspect-video w-full bg-black">
                          <img
                            src={extJob.previewMediaUrl}
                            alt={job.prompt}
                            className="h-full w-full object-contain"
                          />
                        </div>
                      )}

                      <div className="flex flex-1 flex-col justify-between p-4">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`rounded-full px-2.5 py-0.5 text-[10px] font-semibold uppercase ${
                                job.status === 'completed'
                                  ? 'bg-emerald-500/20 text-emerald-300'
                                  : job.status === 'running'
                                  ? 'bg-cyan-500/20 text-cyan-300'
                                  : 'bg-amber-500/20 text-amber-300'
                              }`}
                            >
                              {job.status}
                            </span>
                            <span className="rounded-full bg-white/[0.06] px-2 py-0.5 font-mono text-[10px] text-slate-300">
                              {isDownload ? '权重下载' : job.workflowName || job.modelId}
                            </span>
                            <span className="rounded-full bg-white/[0.06] px-2 py-0.5 font-mono text-[10px] text-cyan-300">
                              {job.mode}
                            </span>
                          </div>
                          <button
                            onClick={() => deleteDoc(doc(db, 'jobs', job.id))}
                            className="rounded-lg p-1 text-slate-500 hover:bg-white/[0.06] hover:text-rose-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>

                        <p className="my-2.5 line-clamp-2 text-xs leading-relaxed text-slate-200">
                          {job.prompt}
                        </p>

                        <div>
                          <div className="mb-1 flex items-center justify-between text-[11px]">
                            <span className="truncate text-slate-400">{job.statusMessage}</span>
                            <span className="ml-2 font-mono text-cyan-300">{job.progress}%</span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
                            <div
                              className={`h-full transition-all duration-500 ${
                                job.status === 'completed' ? 'bg-emerald-400' : 'bg-cyan-400'
                              }`}
                              style={{ width: `${job.progress}%` }}
                            />
                          </div>
                        </div>

                        {job.resultText && (
                          <div className="mt-3 rounded-xl border border-teal-500/30 bg-teal-500/5 p-2.5">
                            <div className="mb-1 flex items-center justify-between">
                              <span className="text-[11px] font-semibold text-teal-300">视频理解结果</span>
                              <button
                                type="button"
                                onClick={() => {
                                  applyBuiltinTemplate('minimax-h3');
                                  const lines = (job.resultText || '').split('\n');
                                  setPrompt(lines[lines.length - 1] || job.resultText || '');
                                  showToast('已将反推提示词填入创作台');
                                }}
                                className="inline-flex items-center gap-1 rounded-md bg-teal-500/20 px-2 py-0.5 text-[10px] text-teal-200"
                              >
                                用此提示词生成 <ArrowRight className="h-3 w-3" />
                              </button>
                            </div>
                            <pre className="whitespace-pre-wrap font-sans text-[11px] text-slate-200">
                              {job.resultText}
                            </pre>
                          </div>
                        )}

                        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-2.5 text-[11px]">
                          {job.outputDrivePath ? (
                            <span className="inline-flex max-w-[68%] items-center gap-1.5 truncate font-mono text-emerald-300">
                              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                              <span className="truncate">{job.outputDrivePath}</span>
                            </span>
                          ) : (
                            <span className="font-mono text-slate-500">{job.quantization}</span>
                          )}
                          {job.workflowGraphJson && (
                            <button
                              type="button"
                              onClick={() =>
                                downloadJsonFile(
                                  `comfy_${job.id.slice(0, 6)}.json`,
                                  job.workflowGraphJson || '{}'
                                )
                              }
                              className="inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.04] px-2 py-1 text-[10px] text-slate-300 hover:text-white"
                            >
                              <Download className="h-3 w-3" />
                              导出 JSON
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {/* VIEW 2: GRAPHICAL NODE WORKFLOW EDITOR (ComfyUI-style DAG) */}
      {workspaceView === 'graph' && (
        <main className="mx-auto w-full max-w-[1600px] flex-1 p-5">
          <NodeCanvas
            graph={canvasGraph}
            workflowName={canvasName}
            templateId={canvasTemplateId}
            driveFolder={driveFolder}
            onChangeGraph={setCanvasGraph}
            onChangeWorkflowName={setCanvasName}
            onApplyTemplate={(tpl) => {
              setCanvasTemplateId(tpl);
              setCanvasGraph(buildTemplateGraph(tpl, driveFolder));
            }}
            onSaveWorkflow={handleSaveCanvasWorkflow}
            onQueueCanvas={handleQueueCanvas}
            saving={savingCanvas}
            queuing={queuingCanvas}
          />
        </main>
      )}

      {/* VIEW 3: 100% ORIGINAL COMFYUI EMBED (COLAB DIRECT TUNNEL + GOOGLE DRIVE ADAPTER) */}
      {workspaceView === 'comfy_live' && (
        <main className="mx-auto flex w-full max-w-[1600px] flex-1 flex-col p-5">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/[0.08] bg-[#111520] p-4">
            <div>
              <h2 className="text-sm font-semibold text-white">
                原版 ComfyUI 完整图形界面（已集成 Google Drive 适配插件）
              </h2>
              <p className="mt-0.5 text-xs text-slate-400">
                在 Colab 运行配套 Notebook 后，会自动启动原版 ComfyUI 并回传加密隧道地址，直接在此完整操作图生图、ControlNet、LoRA 与所有原版节点。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={manualComfyUrl}
                onChange={(e) => setManualComfyUrl(e.target.value)}
                placeholder="手动粘贴 Colab ComfyUI 隧道地址 (https://xxx.trycloudflare.com)"
                className="w-80 rounded-xl border border-white/[0.1] bg-[#090C14] px-3 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-cyan-500"
              />
              {activeComfyLiveUrl && (
                <a
                  href={activeComfyLiveUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-xl bg-cyan-500 px-3 py-1.5 text-xs font-semibold text-slate-950"
                >
                  新标签全屏打开 <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
            </div>
          </div>

          {activeComfyLiveUrl ? (
            <div className="flex-1 overflow-hidden rounded-2xl border border-white/[0.1] bg-black min-h-[680px]">
              <iframe
                src={activeComfyLiveUrl}
                title="Live Colab ComfyUI"
                className="h-[680px] w-full border-0"
                allow="clipboard-read; clipboard-write"
              />
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center rounded-3xl border border-dashed border-white/[0.1] bg-[#0B0E16] p-12 text-center min-h-[520px]">
              <Layers className="h-12 w-12 text-cyan-400/80" />
              <h3 className="mt-4 text-base font-semibold text-white">
                等待 Colab 原版 ComfyUI 后端上线
              </h3>
              <p className="mt-2 max-w-lg text-xs leading-relaxed text-slate-400">
                1. 点击下方下载配套 Notebook 并在 Google Colab（L4 / A100）中运行。<br />
                2. Notebook 会自动挂载 Google Drive、安装自定义 Drive 适配节点、启动原版 ComfyUI 并建立隧道。<br />
                3. 隧道地址会自动同步到这里，完整呈现 100% 原版 ComfyUI 图形界面（也可直接在上方输入框粘贴任意 ComfyUI 地址）。
              </p>
              <div className="mt-5 flex flex-wrap justify-center gap-3">
                <a
                  href="/api/notebook/minimax-h3-colab.ipynb"
                  download="MiniMax_H3_Cloud_Worker.ipynb"
                  className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-cyan-400 to-indigo-500 px-4 py-2.5 text-xs font-bold text-slate-950"
                >
                  <Download className="h-4 w-4" />
                  下载原版 ComfyUI + Drive 适配 Notebook
                </a>
                <button
                  onClick={() => setDrawer('colab')}
                  className="inline-flex items-center gap-2 rounded-xl border border-white/[0.12] bg-white/[0.04] px-4 py-2.5 text-xs font-medium text-white hover:bg-white/[0.08]"
                >
                  获取连接 Token
                </button>
              </div>
            </div>
          )}
        </main>
      )}

      {/* DRAWER 1: IMPORT / SWITCH COMFYUI WORKFLOWS */}
      {drawer === 'workflows' && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-sm">
          <div className="flex h-full w-full max-w-xl flex-col overflow-y-auto border-l border-white/[0.1] bg-[#0D111B] p-6">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-white">ComfyUI 工作流模板与 JSON 导入</h3>
                <p className="text-xs text-slate-400">
                  支持导入原版 ComfyUI .json，自动映射为海螺创作台参数
                </p>
              </div>
              <button onClick={() => setDrawer(null)} className="rounded-lg p-1.5 hover:bg-white/10">
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="mt-5 grid grid-cols-1 gap-2 sm:grid-cols-2">
              {BUILTIN_COMFY_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() => {
                    applyBuiltinTemplate(tpl.id);
                    setDrawer(null);
                  }}
                  className={`rounded-xl border p-3 text-left transition ${
                    activeModelId === tpl.id
                      ? 'border-cyan-400 bg-cyan-500/10'
                      : 'border-white/[0.08] bg-[#131826] hover:border-white/25'
                  }`}
                >
                  <div className="text-xs font-semibold text-white">{tpl.name}</div>
                  <div className="mt-0.5 text-[10px] text-cyan-300">{tpl.badge}</div>
                  <div className="mt-1 text-[11px] text-slate-400">{tpl.description}</div>
                </button>
              ))}
            </div>

            <div className="mt-5 space-y-3 rounded-2xl border border-white/[0.08] bg-[#121724] p-4">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-white">导入自定义 ComfyUI .json</span>
                <input ref={fileInputRef} type="file" accept=".json" onChange={handleFileUpload} className="hidden" />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500/15 px-3 py-1.5 text-xs font-medium text-cyan-300"
                >
                  <Upload className="h-3.5 w-3.5" /> 选择本地 .json
                </button>
              </div>
              <input
                type="text"
                value={importName}
                onChange={(e) => setImportName(e.target.value)}
                placeholder="工作流名称..."
                className="w-full rounded-xl border border-white/[0.08] bg-[#090C14] px-3 py-2 text-xs outline-none"
              />
              <textarea
                rows={6}
                value={importJsonText}
                onChange={(e) => setImportJsonText(e.target.value)}
                placeholder='粘贴 ComfyUI 导出的 API JSON 或标准工作流 JSON...'
                className="w-full rounded-xl border border-white/[0.08] bg-[#090C14] p-3 font-mono text-[11px] outline-none"
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => handleImportComfyJson(false)}
                  className="flex-1 rounded-xl border border-white/[0.1] bg-white/[0.04] py-2 text-xs font-medium"
                >
                  仅载入使用
                </button>
                <button
                  type="button"
                  onClick={() => handleImportComfyJson(true)}
                  className="flex-1 rounded-xl bg-cyan-500 py-2 text-xs font-semibold text-slate-950"
                >
                  载入并保存到云端
                </button>
              </div>
            </div>

            {workflows.length > 0 && (
              <div className="mt-5 space-y-2">
                <div className="text-xs font-semibold text-slate-300">云端已保存工作流 ({workflows.length})</div>
                {workflows.map((wf) => (
                  <div
                    key={wf.id}
                    className="flex items-center justify-between rounded-xl border border-white/[0.08] bg-[#131826] p-3"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-white">{wf.name}</div>
                      <div className="font-mono text-[10px] text-slate-400">{wf.mode}</div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          try {
                            const raw = JSON.parse(wf.nodesJson);
                            if (Array.isArray(raw.nodes) && Array.isArray(raw.edges)) {
                              setCanvasGraph(raw);
                              setCanvasName(wf.name);
                              setWorkspaceView('graph');
                            } else {
                              const parsedWf = parseComfyWorkflow(raw);
                              setActiveWorkflow(parsedWf.workflow);
                              setActiveWorkflowName(wf.name);
                              setWorkspaceView('studio');
                            }
                            setDrawer(null);
                            showToast(`已加载：${wf.name}`);
                          } catch {
                            showToast('工作流解析失败');
                          }
                        }}
                        className="rounded-lg bg-cyan-500/15 px-2.5 py-1 text-xs text-cyan-300"
                      >
                        载入
                      </button>
                      <button
                        onClick={() => deleteDoc(doc(db, 'workflows', wf.id))}
                        className="p-1 text-slate-500 hover:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* DRAWER 2: WEIGHT DOWNLOADER */}
      {drawer === 'weights' && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-sm">
          <div className="flex h-full w-full max-w-xl flex-col overflow-y-auto border-l border-white/[0.1] bg-[#0D111B] p-6">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-white">自定义权重下载与管理</h3>
                <p className="text-xs text-slate-400">
                  下发给 Colab 后台用 aria2c 高速下载到 ComfyUI 或 Google Drive
                </p>
              </div>
              <button onClick={() => setDrawer(null)} className="rounded-lg p-1.5 hover:bg-white/10">
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="mt-5 space-y-3 rounded-2xl border border-white/[0.08] bg-[#121724] p-4">
              <input
                type="text"
                value={dlUrl}
                onChange={(e) => setDlUrl(e.target.value)}
                placeholder="https://huggingface.co/.../resolve/main/model.safetensors"
                className="w-full rounded-xl border border-white/[0.08] bg-[#090C14] px-3 py-2 font-mono text-xs outline-none"
              />
              <div className="grid grid-cols-2 gap-2.5">
                <input
                  type="text"
                  value={dlFilename}
                  onChange={(e) => setDlFilename(e.target.value)}
                  placeholder="保存文件名（留空自动识别）"
                  className="rounded-xl border border-white/[0.08] bg-[#090C14] px-3 py-2 font-mono text-xs outline-none"
                />
                <select
                  value={dlFolder}
                  onChange={(e) => setDlFolder(e.target.value)}
                  className="rounded-xl border border-white/[0.08] bg-[#090C14] px-3 py-2 font-mono text-xs outline-none"
                >
                  <option value="diffusion_models">models/diffusion_models</option>
                  <option value="checkpoints">models/checkpoints</option>
                  <option value="text_encoders">models/text_encoders</option>
                  <option value="vae">models/vae</option>
                  <option value="loras">models/loras</option>
                </select>
              </div>
              <label className="flex items-center gap-2 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={dlSaveToDrive}
                  onChange={(e) => setDlSaveToDrive(e.target.checked)}
                />
                持久化保存到 Google Drive (extra_model_paths.yaml 自动挂载)
              </label>
              <button
                type="button"
                disabled={dlSubmitting}
                onClick={() => handleDispatchWeightDownload(dlUrl, dlFilename, dlFolder, dlSaveToDrive)}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-violet-500 py-2 text-xs font-semibold text-white hover:bg-violet-400"
              >
                <CloudDownload className="h-4 w-4" />
                {dlSubmitting ? '下发中...' : '下发到 Colab 后台下载'}
              </button>
            </div>

            <div className="mt-5 space-y-2.5">
              {WEIGHT_DOWNLOAD_PRESETS.map((p) => (
                <div
                  key={p.filename}
                  className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.08] bg-[#131826] p-3"
                >
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold text-white">{p.name}</div>
                    <div className="truncate font-mono text-[10px] text-slate-400">
                      models/{p.folder}/{p.filename} · {p.size}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleDispatchWeightDownload(p.url, p.filename, p.folder, dlSaveToDrive)}
                    className="shrink-0 rounded-lg bg-cyan-500/15 px-3 py-1.5 text-xs font-medium text-cyan-300"
                  >
                    下载
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* DRAWER 3: COLAB BRIDGE */}
      {drawer === 'colab' && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-sm">
          <div className="flex h-full w-full max-w-xl flex-col overflow-y-auto border-l border-white/[0.1] bg-[#0D111B] p-6">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-white">连接 Colab 原版 ComfyUI 后端</h3>
                <p className="text-xs text-slate-400">
                  自动挂载 Google Drive、安装 Drive 适配节点、启动原版 ComfyUI 并建立在线预览与直连隧道
                </p>
              </div>
              <button onClick={() => setDrawer(null)} className="rounded-lg p-1.5 hover:bg-white/10">
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="mt-5 space-y-4">
              <a
                href="/api/notebook/minimax-h3-colab.ipynb"
                download="MiniMax_H3_Cloud_Worker.ipynb"
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-cyan-400 to-indigo-500 py-2.5 text-xs font-bold text-slate-950"
              >
                <Download className="h-4 w-4" />
                下载原版 ComfyUI + Drive 适配 Notebook (.ipynb)
              </a>

              <div className="flex items-center justify-between rounded-xl border border-white/[0.08] bg-[#121724] p-3">
                <span className="inline-flex items-center gap-2 text-xs text-slate-200">
                  <Terminal className="h-4 w-4 text-cyan-400" />
                  生成 Colab 连接凭证 (STUDIO_TOKEN)
                </span>
                <button
                  onClick={handleGenerateToken}
                  className="rounded-lg bg-cyan-500/15 px-3 py-1.5 text-xs font-medium text-cyan-300"
                >
                  生成 Token
                </button>
              </div>

              <div className="relative rounded-xl border border-white/[0.08] bg-[#090C14] p-3.5">
                <button
                  onClick={() =>
                    copyText(
                      'colab_cfg',
                      `STUDIO_URL = "${studioOrigin}"\nSTUDIO_TOKEN = "${workerToken || '<请先点击生成 Token>'}"`
                    )
                  }
                  className="absolute right-3 top-3 inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-2 py-1 text-[10px] text-slate-200"
                >
                  <Copy className="h-3 w-3" />
                  {copiedKey === 'colab_cfg' ? '已复制' : '复制'}
                </button>
                <pre className="overflow-x-auto pr-16 font-mono text-[11px] text-cyan-200">
{`STUDIO_URL = "${studioOrigin}"
STUDIO_TOKEN = "${workerToken || '<请先点击上方生成 Token>'}"`}
                </pre>
              </div>

              <div className="space-y-2">
                <div className="text-xs font-semibold text-slate-300">在线节点 ({workers.length})</div>
                {workers.map((w) => (
                  <div key={w.id} className="rounded-xl border border-white/[0.08] bg-[#131826] p-3 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-white">{w.name}</span>
                      <span className="font-mono text-[10px] text-cyan-300">
                        {w.gpuType} · {w.vramGb}GB
                      </span>
                    </div>
                    <div className="mt-1 flex items-center gap-2 font-mono text-[10px] text-slate-400">
                      <HardDrive className="h-3 w-3 text-amber-400" /> {w.drivePath}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
