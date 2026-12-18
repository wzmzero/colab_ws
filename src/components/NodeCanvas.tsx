import React, { useRef, useState } from 'react';
import {
  Cpu,
  Download,
  Eye,
  Film,
  FolderSync,
  Image as ImageIcon,
  Layers,
  Link2,
  Play,
  Plus,
  Save,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  CanvasTemplateId,
  ComfyNodeType,
  PortType,
  WorkflowEdge,
  WorkflowGraph,
  WorkflowNode,
} from '../types';

interface NodeCanvasProps {
  graph: WorkflowGraph;
  workflowName: string;
  templateId: CanvasTemplateId;
  driveFolder: string;
  onChangeGraph: (next: WorkflowGraph) => void;
  onChangeWorkflowName: (name: string) => void;
  onApplyTemplate: (templateId: CanvasTemplateId) => void;
  onSaveWorkflow: () => Promise<void>;
  onQueueCanvas: () => Promise<void>;
  saving: boolean;
  queuing: boolean;
}

const NODE_WIDTH = 252;
const HEADER_H = 44;

const portColors: Record<PortType, string> = {
  MODEL: '#a78bfa',
  CONDITIONING: '#22d3ee',
  MEDIA: '#fbbf24',
  TEXT: '#2dd4bf',
  LATENT: '#34d399',
  OUTPUT: '#fb7185',
};

const accentClasses: Record<string, string> = {
  cyan: 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300',
  violet: 'border-violet-500/40 bg-violet-500/10 text-violet-300',
  amber: 'border-amber-500/40 bg-amber-500/10 text-amber-300',
  teal: 'border-teal-500/40 bg-teal-500/10 text-teal-300',
  emerald: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300',
  sky: 'border-sky-500/40 bg-sky-500/10 text-sky-300',
  rose: 'border-rose-500/40 bg-rose-500/10 text-rose-300',
};

const NODE_CATALOG: {
  type: ComfyNodeType;
  label: string;
  subtitle: string;
  accent: string;
  inputs: WorkflowNode['inputs'];
  outputs: WorkflowNode['outputs'];
  defaultParams: WorkflowNode['params'];
}[] = [
  {
    type: 'checkpoint_loader',
    label: '权重加载器',
    subtitle: 'LoadCheckpoint (HF/Drive)',
    accent: 'violet',
    inputs: [],
    outputs: [{ name: 'model', type: 'MODEL' }],
    defaultParams: {
      modelId: 'minimax-h3',
      quantization: 'INT8-ConvRot',
      checkpointUri: 'hf://Comfy-Org/MiniMax-H3/minimax_h3_int8_convrot.safetensors',
      sageAttention: true,
    },
  },
  {
    type: 'media_loader',
    label: 'Drive 媒体输入',
    subtitle: 'LoadMediaFromDrive',
    accent: 'amber',
    inputs: [],
    outputs: [{ name: 'media', type: 'MEDIA' }],
    defaultParams: { uri: 'gdrive://MyDrive/H3_Studio/refs/input.mp4', sampleFps: 2 },
  },
  {
    type: 'vlm_understand',
    label: 'VLM 视频理解',
    subtitle: 'Qwen3-VL / InternVL',
    accent: 'teal',
    inputs: [{ name: 'media', type: 'MEDIA' }],
    outputs: [{ name: 'text', type: 'TEXT' }],
    defaultParams: {
      modelId: 'qwen3-vl-understand',
      quantization: 'AWQ-4bit',
      autoFreeVram: true,
      instruction: '分析画面镜头运动、主体与音效，反推高质量视频生成提示词。',
    },
  },
  {
    type: 'prompt_encode',
    label: '多模态提示词编码',
    subtitle: 'PromptEncode',
    accent: 'cyan',
    inputs: [{ name: 'text_in', type: 'TEXT' }],
    outputs: [{ name: 'cond', type: 'CONDITIONING' }],
    defaultParams: { prompt: '电影级广角推镜头，细节丰富，原生立体声音效。', stereoAudio: true },
  },
  {
    type: 'sampler',
    label: '通用 DiT 采样器',
    subtitle: 'KSampler / DiT',
    accent: 'emerald',
    inputs: [
      { name: 'model', type: 'MODEL' },
      { name: 'cond', type: 'CONDITIONING' },
      { name: 'media', type: 'MEDIA' },
    ],
    outputs: [{ name: 'latent', type: 'LATENT' }],
    defaultParams: { steps: 20, resolution: '768p', durationSec: 5, aspectRatio: '16:9' },
  },
  {
    type: 'vae_decode',
    label: '视音频 VAE 解码',
    subtitle: 'AVVAEDecode',
    accent: 'sky',
    inputs: [{ name: 'latent', type: 'LATENT' }],
    outputs: [{ name: 'output', type: 'OUTPUT' }],
    defaultParams: { fps: 24, tiledDecode: true },
  },
  {
    type: 'drive_sink',
    label: 'Drive 自动归档',
    subtitle: 'SaveToGoogleDrive',
    accent: 'rose',
    inputs: [{ name: 'output', type: 'OUTPUT' }],
    outputs: [],
    defaultParams: { driveFolder: '/content/drive/MyDrive/H3_Studio/outputs', saveWorkflowJson: true },
  },
];

function NodeIcon({ type }: { type: ComfyNodeType }) {
  switch (type) {
    case 'checkpoint_loader':
      return <Cpu className="h-3.5 w-3.5" />;
    case 'media_loader':
      return <ImageIcon className="h-3.5 w-3.5" />;
    case 'vlm_understand':
      return <Eye className="h-3.5 w-3.5" />;
    case 'prompt_encode':
      return <Sparkles className="h-3.5 w-3.5" />;
    case 'sampler':
      return <Layers className="h-3.5 w-3.5" />;
    case 'vae_decode':
      return <Film className="h-3.5 w-3.5" />;
    case 'drive_sink':
      return <FolderSync className="h-3.5 w-3.5" />;
  }
}

export const NodeCanvas: React.FC<NodeCanvasProps> = ({
  graph,
  workflowName,
  templateId,
  driveFolder,
  onChangeGraph,
  onChangeWorkflowName,
  onApplyTemplate,
  onSaveWorkflow,
  onQueueCanvas,
  saving,
  queuing,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [selectedId, setSelectedId] = useState<string>(graph.nodes[0]?.id || '');
  const [pendingWire, setPendingWire] = useState<{
    fromNode: string;
    fromPort: string;
    portType: PortType;
  } | null>(null);
  const [dragging, setDragging] = useState<{
    id: string;
    offsetX: number;
    offsetY: number;
  } | null>(null);

  const selectedNode = graph.nodes.find((n) => n.id === selectedId) || graph.nodes[0];

  const handlePointerDown = (e: React.PointerEvent, node: WorkflowNode) => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    setSelectedId(node.id);
    setDragging({
      id: node.id,
      offsetX: e.clientX - rect.left - node.x,
      offsetY: e.clientY - rect.top - node.y,
    });
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!dragging || !containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    const nx = Math.max(8, Math.min(rect.width - NODE_WIDTH - 8, e.clientX - rect.left - dragging.offsetX));
    const ny = Math.max(8, Math.min(rect.height - 130, e.clientY - rect.top - dragging.offsetY));
    onChangeGraph({
      ...graph,
      nodes: graph.nodes.map((n) => (n.id === dragging.id ? { ...n, x: Math.round(nx), y: Math.round(ny) } : n)),
    });
  };

  const addNodeFromCatalog = (item: (typeof NODE_CATALOG)[number]) => {
    const id = `n_${item.type}_${Date.now().toString(36).slice(-4)}`;
    const newNode: WorkflowNode = {
      id,
      type: item.type,
      title: item.label,
      subtitle: item.subtitle,
      x: 120 + ((graph.nodes.length * 42) % 360),
      y: 60 + ((graph.nodes.length * 36) % 240),
      accent: item.accent,
      inputs: item.inputs,
      outputs: item.outputs,
      params:
        item.type === 'drive_sink'
          ? { ...item.defaultParams, driveFolder }
          : { ...item.defaultParams },
    };
    onChangeGraph({ ...graph, nodes: [...graph.nodes, newNode] });
    setSelectedId(id);
  };

  const deleteNode = (nodeId: string) => {
    onChangeGraph({
      nodes: graph.nodes.filter((n) => n.id !== nodeId),
      edges: graph.edges.filter((e) => e.fromNode !== nodeId && e.toNode !== nodeId),
    });
    if (selectedId === nodeId) setSelectedId('');
  };

  const completeWire = (toNode: string, toPort: string) => {
    if (!pendingWire || pendingWire.fromNode === toNode) {
      setPendingWire(null);
      return;
    }
    const exists = graph.edges.some(
      (e) =>
        e.fromNode === pendingWire.fromNode &&
        e.fromPort === pendingWire.fromPort &&
        e.toNode === toNode &&
        e.toPort === toPort
    );
    if (!exists) {
      const nextEdge: WorkflowEdge = {
        id: `e_${Date.now().toString(36)}`,
        fromNode: pendingWire.fromNode,
        fromPort: pendingWire.fromPort,
        toNode,
        toPort,
        portType: pendingWire.portType,
      };
      onChangeGraph({ ...graph, edges: [...graph.edges, nextEdge] });
    }
    setPendingWire(null);
  };

  const removeEdge = (edgeId: string) => {
    onChangeGraph({ ...graph, edges: graph.edges.filter((e) => e.id !== edgeId) });
  };

  const updateNodeParam = (nodeId: string, key: string, value: string | number | boolean) => {
    onChangeGraph({
      ...graph,
      nodes: graph.nodes.map((n) =>
        n.id === nodeId ? { ...n, params: { ...n.params, [key]: value } } : n
      ),
    });
  };

  const exportComfyJson = () => {
    const payload = {
      schema: 'cloud-comfyui-dag/v2',
      name: workflowName,
      templateId,
      driveFolder,
      graph,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${workflowName.replace(/\s+/g, '_') || 'cloud_comfyui_workflow'}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-4">
      {/* ComfyUI-style Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-[#111520] p-3">
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={workflowName}
            maxLength={120}
            onChange={(e) => onChangeWorkflowName(e.target.value)}
            placeholder="工作流名称..."
            className="w-52 rounded-lg border bg-[#0B0E15] px-3 py-1.5 text-xs text-slate-100 outline-none focus:border-cyan-500"
          />
          <div className="flex flex-wrap items-center gap-1 rounded-lg border bg-[#0B0E15] p-1 text-[11px]">
            {(
              [
                { id: 'minimax-h3', label: 'MiniMax H3 (默认)' },
                { id: 'wan-2.2', label: 'Wan 2.2' },
                { id: 'ltx-2.5', label: 'LTX-2.5' },
                { id: 'qwen3-vl-understand', label: 'Qwen3-VL 视频理解' },
                { id: 'vlm-to-h3-pipeline', label: '理解 → H3 串联' },
              ] as const
            ).map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                onClick={() => onApplyTemplate(tpl.id)}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  templateId === tpl.id
                    ? 'bg-cyan-500/20 text-cyan-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tpl.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={exportComfyJson}
            className="inline-flex items-center gap-1.5 rounded-lg border bg-[#0B0E15] px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-500"
          >
            <Download className="h-3.5 w-3.5" />
            导出 JSON
          </button>
          <button
            type="button"
            onClick={onSaveWorkflow}
            disabled={saving}
            className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-3 py-1.5 text-xs font-medium text-cyan-200 hover:bg-cyan-500/20 disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? '保存中...' : '保存模板'}
          </button>
          <button
            type="button"
            onClick={onQueueCanvas}
            disabled={queuing}
            className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-500 to-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:opacity-95 disabled:opacity-50"
          >
            <Play className="h-3.5 w-3.5" />
            {queuing ? '提交中...' : 'Queue Prompt 执行画布'}
          </button>
        </div>
      </div>

      {/* Node Catalog Strip */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border bg-[#111520] px-3 py-2">
        <span className="text-[11px] font-medium text-slate-400">添加节点：</span>
        {NODE_CATALOG.map((item) => (
          <button
            key={item.type}
            type="button"
            onClick={() => addNodeFromCatalog(item)}
            className="inline-flex items-center gap-1 rounded-md border bg-[#0B0E15] px-2 py-1 text-[11px] text-slate-200 hover:border-cyan-500/50 hover:text-cyan-200"
          >
            <Plus className="h-3 w-3 text-cyan-400" />
            {item.label}
          </button>
        ))}
        {pendingWire && (
          <span className="ml-auto inline-flex items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-200">
            <Link2 className="h-3 w-3" />
            连线模式：请点击目标节点的左侧输入端口（点击空白取消）
          </span>
        )}
      </div>

      {/* Canvas + Inspector */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        <div
          ref={containerRef}
          onPointerMove={handlePointerMove}
          onPointerUp={() => setDragging(null)}
          onPointerLeave={() => setDragging(null)}
          onClick={() => {
            if (pendingWire) setPendingWire(null);
          }}
          className="studio-grid relative h-[540px] overflow-x-auto overflow-y-hidden rounded-xl border xl:col-span-8 select-none"
        >
          <div className="relative h-full min-w-[940px]">
            <svg className="pointer-events-none absolute inset-0 h-full w-full">
              {graph.edges.map((edge) => {
                const fromNode = graph.nodes.find((n) => n.id === edge.fromNode);
                const toNode = graph.nodes.find((n) => n.id === edge.toNode);
                if (!fromNode || !toNode) return null;
                const outIdx = Math.max(0, fromNode.outputs.findIndex((p) => p.name === edge.fromPort));
                const inIdx = Math.max(0, toNode.inputs.findIndex((p) => p.name === edge.toPort));
                const x1 = fromNode.x + NODE_WIDTH;
                const y1 = fromNode.y + HEADER_H + 16 + outIdx * 20;
                const x2 = toNode.x;
                const y2 = toNode.y + HEADER_H + 16 + inIdx * 20;
                const dx = Math.max(48, Math.abs(x2 - x1) * 0.45);
                const path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
                const stroke = portColors[edge.portType] || '#22d3ee';
                return (
                  <g key={edge.id}>
                    <path d={path} fill="none" stroke={stroke} strokeOpacity="0.65" strokeWidth="2.4" />
                    <circle cx={x1} cy={y1} r="4" fill={stroke} />
                    <circle cx={x2} cy={y2} r="4" fill={stroke} />
                  </g>
                );
              })}
            </svg>

            {graph.nodes.map((node) => {
              const isSelected = node.id === selectedNode?.id;
              return (
                <div
                  key={node.id}
                  onPointerDown={(e) => handlePointerDown(e, node)}
                  onClick={(e) => e.stopPropagation()}
                  style={{ left: node.x, top: node.y, width: NODE_WIDTH }}
                  className={`absolute cursor-grab rounded-xl border bg-[#131826]/95 shadow-xl backdrop-blur active:cursor-grabbing ${
                    isSelected
                      ? 'border-cyan-400 ring-2 ring-cyan-500/25'
                      : 'border-slate-700/60 hover:border-slate-500'
                  }`}
                >
                  <div
                    className={`flex items-center justify-between gap-2 rounded-t-xl border-b px-3 py-2 ${
                      accentClasses[node.accent] || accentClasses.cyan
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <NodeIcon type={node.type} />
                      <div className="min-w-0">
                        <div className="truncate text-xs font-semibold">{node.title}</div>
                        <div className="truncate text-[10px] opacity-80">{node.subtitle}</div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={() => deleteNode(node.id)}
                      title="删除节点"
                      className="rounded p-1 opacity-70 hover:bg-black/25 hover:opacity-100"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>

                  {/* Typed Ports Row */}
                  {(node.inputs.length > 0 || node.outputs.length > 0) && (
                    <div className="flex items-start justify-between border-b bg-[#0D111C] px-2 py-1.5 text-[10px]">
                      <div className="space-y-1">
                        {node.inputs.map((p) => (
                          <button
                            key={p.name}
                            type="button"
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={() => completeWire(node.id, p.name)}
                            className="flex items-center gap-1.5 rounded px-1 py-0.5 hover:bg-slate-800"
                          >
                            <span
                              className="h-2.5 w-2.5 rounded-full"
                              style={{ backgroundColor: portColors[p.type] }}
                            />
                            <span className="font-mono text-slate-300">{p.name}</span>
                          </button>
                        ))}
                      </div>
                      <div className="space-y-1 text-right">
                        {node.outputs.map((p) => (
                          <button
                            key={p.name}
                            type="button"
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={() =>
                              setPendingWire({ fromNode: node.id, fromPort: p.name, portType: p.type })
                            }
                            className="ml-auto flex items-center gap-1.5 rounded px-1 py-0.5 hover:bg-slate-800"
                          >
                            <span className="font-mono text-slate-300">{p.name}</span>
                            <span
                              className="h-2.5 w-2.5 rounded-full"
                              style={{ backgroundColor: portColors[p.type] }}
                            />
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Compact Params Preview */}
                  <div className="space-y-1 px-3 py-2 text-[10px] text-slate-300">
                    {Object.entries(node.params)
                      .slice(0, 4)
                      .map(([k, v]) => (
                        <div key={k} className="flex items-center justify-between gap-2">
                          <span className="truncate font-mono text-slate-400">{k}</span>
                          <span className="max-w-[130px] truncate rounded bg-[#0B0E15] px-1.5 py-0.5 font-mono text-slate-200">
                            {String(v)}
                          </span>
                        </div>
                      ))}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="pointer-events-none absolute bottom-3 left-3 rounded-md border bg-[#0B0E15]/85 px-2.5 py-1 text-[11px] text-slate-400">
            拖拽移动节点 · 点击右侧输出圆点再点击左侧输入圆点即可连线
          </div>
        </div>

        {/* Right Inspector + Edges List */}
        <div className="space-y-4 rounded-xl border bg-[#111520] p-4 xl:col-span-4">
          {selectedNode ? (
            <div className="space-y-3">
              <div>
                <div className="text-[11px] font-medium uppercase tracking-wider text-cyan-400">
                  节点属性检查器
                </div>
                <h3 className="mt-0.5 text-sm font-semibold text-slate-100">{selectedNode.title}</h3>
                <p className="text-[11px] text-slate-400">{selectedNode.subtitle}</p>
              </div>
              <div className="space-y-2.5 border-t pt-3">
                {Object.entries(selectedNode.params).map(([key, value]) => (
                  <div key={key} className="space-y-1">
                    <label className="block font-mono text-[11px] text-slate-300">{key}</label>
                    {typeof value === 'boolean' ? (
                      <button
                        type="button"
                        onClick={() => updateNodeParam(selectedNode.id, key, !value)}
                        className={`w-full rounded-lg border px-3 py-1.5 text-left text-xs font-medium ${
                          value
                            ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                            : 'border-slate-700 bg-[#0B0E15] text-slate-400'
                        }`}
                      >
                        {value ? '已启用 (true)' : '未启用 (false)'}
                      </button>
                    ) : typeof value === 'number' ? (
                      <input
                        type="number"
                        value={value}
                        onChange={(e) => updateNodeParam(selectedNode.id, key, Number(e.target.value))}
                        className="w-full rounded-lg border bg-[#0B0E15] px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-cyan-500"
                      />
                    ) : String(value).length > 44 ? (
                      <textarea
                        rows={3}
                        value={value}
                        onChange={(e) => updateNodeParam(selectedNode.id, key, e.target.value)}
                        className="w-full rounded-lg border bg-[#0B0E15] px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-cyan-500"
                      />
                    ) : (
                      <input
                        type="text"
                        value={value}
                        onChange={(e) => updateNodeParam(selectedNode.id, key, e.target.value)}
                        className="w-full rounded-lg border bg-[#0B0E15] px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-cyan-500"
                      />
                    )}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <p className="text-xs text-slate-400">点击画布上的任意节点查看和修改参数</p>
          )}

          {/* Edge Manager */}
          <div className="border-t pt-3">
            <div className="mb-2 text-[11px] font-medium text-slate-400">
              当前连线 ({graph.edges.length})
            </div>
            <div className="max-h-36 space-y-1.5 overflow-y-auto">
              {graph.edges.map((edge) => (
                <div
                  key={edge.id}
                  className="flex items-center justify-between rounded-lg border bg-[#0B0E15] px-2.5 py-1 font-mono text-[10px] text-slate-300"
                >
                  <span className="truncate">
                    {edge.fromNode}.{edge.fromPort} → {edge.toNode}.{edge.toPort}
                  </span>
                  <button
                    type="button"
                    onClick={() => removeEdge(edge.id)}
                    className="ml-2 text-slate-500 hover:text-rose-400"
                  >
                    断开
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
