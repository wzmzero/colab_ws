/**
 * ComfyUI-CloudDrive-Studio — Native ComfyUI Frontend Mod ("魔改不重构")
 * Loaded natively by ComfyUI via WEB_DIRECTORY = "./web".
 *
 * Keeps 100% of original ComfyUI's LiteGraph / Vue canvas intact and extends it with:
 * 1. Dynamic Quick Drawer: auto-discovers editable widgets (Prompts, Checkpoints/UNETs,
 *    KSampler steps/seed, Drive media paths) from WHATEVER graph is currently on canvas,
 *    and triggers native app.queuePrompt(0, 1).
 * 2. 1-Click Starter Templates: loads real ComfyUI node graphs (MiniMax H3, Wan 2.2,
 *    Image-to-Image I2I) directly onto the native ComfyUI canvas via app.loadGraphData().
 * 3. Weight Downloader: aria2c background download from HF/URL to Google Drive or local
 *    ComfyUI models/, plus native app.refreshComboInNodes().
 * 4. Google Drive Gallery & Inline Video/Image Preview + Auto-Sync on ComfyUI execution.
 */

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const WEIGHT_PRESETS = [
  {
    name: "MiniMax-H3 DiT (INT8-ConvRot 推荐)",
    folder: "diffusion_models",
    filename: "minimax_h3_int8_convrot.safetensors",
    size: "20.9 GB",
    url: "https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/split_files/diffusion_models/minimax_h3_int8_convrot.safetensors",
  },
  {
    name: "MiniMax-H3 Text Encoder (Qwen3-VL NVFP4)",
    folder: "text_encoders",
    filename: "qwen3_vl_nvfp4.safetensors",
    size: "15.7 GB",
    url: "https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/split_files/text_encoders/qwen3_vl_nvfp4.safetensors",
  },
  {
    name: "Wan 2.2 14B Video (FP8)",
    folder: "diffusion_models",
    filename: "wan2.2_t2v_14B_fp8.safetensors",
    size: "14.3 GB",
    url: "https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/split_files/diffusion_models/wan2.2_t2v_14B_fp8.safetensors",
  },
  {
    name: "LTX-2.5 Fast AV (FP8)",
    folder: "checkpoints",
    filename: "ltx-2.5-fp8.safetensors",
    size: "9.6 GB",
    url: "https://huggingface.co/Lightricks/LTX-2.5/resolve/main/ltx-2.5-fp8.safetensors",
  },
  {
    name: "MiniMax-H3-Turbo 加速 LoRA",
    folder: "loras",
    filename: "h3_turbo_lora.safetensors",
    size: "1.2 GB",
    url: "https://huggingface.co/ModelTC/Minimax-H3-Turbo/resolve/main/h3_turbo_lora.safetensors",
  },
];

// Native ComfyUI LiteGraph templates loaded directly onto ComfyUI's real canvas
const NATIVE_TEMPLATES = {
  minimax_h3: {
    label: "MiniMax H3 音视频模板 (默认)",
    desc: "UNETLoader + Qwen3-VL + KSampler + Google Drive 归档",
    graph: {
      last_node_id: 6,
      last_link_id: 4,
      nodes: [
        {
          id: 1,
          type: "UNETLoader",
          pos: [80, 120],
          size: [300, 82],
          widgets_values: ["minimax_h3_int8_convrot.safetensors", "default"],
        },
        {
          id: 2,
          type: "CLIPLoader",
          pos: [80, 260],
          size: [300, 82],
          widgets_values: ["qwen3_vl_nvfp4.safetensors", "minimax_h3"],
        },
        {
          id: 3,
          type: "CLIPTextEncode",
          pos: [430, 220],
          size: [340, 140],
          widgets_values: [
            "霓虹雨夜的东京街头，电影级慢推镜头，穿透明雨衣的女孩回头微笑，伴随清晰雨滴落伞声与远处电车环境音。",
          ],
        },
        {
          id: 4,
          type: "KSampler",
          pos: [820, 120],
          size: [300, 262],
          widgets_values: [428819, "randomize", 20, 1.0, "euler", "simple", 1.0],
        },
        {
          id: 5,
          type: "GoogleDriveImageSaver",
          pos: [1170, 140],
          size: [280, 106],
          widgets_values: ["minimax_h3", "/content/drive/MyDrive/H3_Studio/outputs"],
        },
      ],
      links: [
        [1, 2, 0, 3, 0, "CLIP"],
        [2, 1, 0, 4, 0, "MODEL"],
        [3, 3, 0, 4, 1, "CONDITIONING"],
      ],
      groups: [],
      config: {},
      extra: {},
      version: 0.4,
    },
  },
  i2i_drive: {
    label: "图生图 I2I + Drive 归档模板",
    desc: "LoadImage + Checkpoint + KSampler (denoise 0.65) + GoogleDriveImageSaver",
    graph: {
      last_node_id: 7,
      last_link_id: 6,
      nodes: [
        {
          id: 1,
          type: "CheckpointLoaderSimple",
          pos: [60, 100],
          size: [315, 98],
          widgets_values: ["ltx-2.5-fp8.safetensors"],
        },
        {
          id: 2,
          type: "LoadImage",
          pos: [60, 250],
          size: [315, 220],
          widgets_values: ["example.png", "image"],
        },
        {
          id: 3,
          type: "VAEEncode",
          pos: [420, 310],
          size: [210, 46],
        },
        {
          id: 4,
          type: "CLIPTextEncode",
          pos: [420, 100],
          size: [320, 140],
          widgets_values: ["赛博朋克电影质感，高细节光影重绘，保留主体构图"],
        },
        {
          id: 5,
          type: "KSampler",
          pos: [790, 100],
          size: [300, 262],
          widgets_values: [102400, "randomize", 20, 7.0, "euler", "normal", 0.65],
        },
        {
          id: 6,
          type: "VAEDecode",
          pos: [1130, 140],
          size: [200, 46],
        },
        {
          id: 7,
          type: "GoogleDriveImageSaver",
          pos: [1370, 120],
          size: [280, 106],
          widgets_values: ["i2i_out", "/content/drive/MyDrive/H3_Studio/outputs"],
        },
      ],
      links: [
        [1, 1, 0, 5, 0, "MODEL"],
        [2, 1, 1, 4, 0, "CLIP"],
        [3, 1, 2, 3, 1, "VAE"],
        [4, 2, 0, 3, 0, "IMAGE"],
        [5, 4, 0, 5, 1, "CONDITIONING"],
        [6, 3, 0, 5, 3, "LATENT"],
      ],
      groups: [],
      config: {},
      extra: {},
      version: 0.4,
    },
  },
};

function injectStyles() {
  if (document.getElementById("cd-studio-style")) return;
  const style = document.createElement("style");
  style.id = "cd-studio-style";
  style.textContent = `
    #cd-studio-bar {
      position: fixed; top: 10px; right: 16px; z-index: 9990;
      display: flex; align-items: center; gap: 6px;
      background: rgba(11, 14, 22, 0.92); backdrop-filter: blur(12px);
      border: 1px solid rgba(255,255,255,0.14); border-radius: 999px;
      padding: 6px 10px; box-shadow: 0 10px 30px rgba(0,0,0,0.45);
      font-family: Inter, system-ui, sans-serif; color: #f1f5f9;
    }
    .cd-btn {
      border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.05);
      color: #e2e8f0; border-radius: 999px; padding: 5px 11px; font-size: 12px;
      font-weight: 600; cursor: pointer; transition: all .15s ease;
    }
    .cd-btn:hover { background: rgba(255,255,255,0.14); color: #fff; }
    .cd-btn-primary {
      background: linear-gradient(90deg, #22d3ee, #6366f1); color: #090b10; border: none;
    }
    .cd-btn-primary:hover { filter: brightness(1.1); color: #090b10; }
    #cd-drawer-backdrop {
      position: fixed; inset: 0; z-index: 9995; background: rgba(0,0,0,0.55);
      backdrop-filter: blur(4px); display: none; justify-content: flex-end;
      font-family: Inter, system-ui, sans-serif; color: #f1f5f9;
    }
    #cd-drawer {
      width: 520px; max-width: 95vw; height: 100%; background: #0d111b;
      border-left: 1px solid rgba(255,255,255,0.1); padding: 20px;
      overflow-y: auto; box-sizing: border-box;
    }
    .cd-card {
      background: #131826; border: 1px solid rgba(255,255,255,0.08);
      border-radius: 14px; padding: 14px; margin-bottom: 12px;
    }
    .cd-input, .cd-select, .cd-textarea {
      width: 100%; box-sizing: border-box; background: #090c14;
      border: 1px solid rgba(255,255,255,0.12); border-radius: 10px;
      color: #f8fafc; padding: 8px 10px; font-size: 12px; margin-top: 6px;
    }
    .cd-label { font-size: 11px; color: #94a3b8; display: block; margin-top: 8px; }
    .cd-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .cd-badge {
      font-size: 10px; padding: 2px 8px; border-radius: 999px;
      background: rgba(34,211,238,0.15); color: #67e8f9; font-family: monospace;
    }
    .cd-video { width: 100%; border-radius: 10px; background: #000; margin-top: 8px; max-height: 260px; }
  `;
  document.head.appendChild(style);
}

function getCanvasNodes() {
  return app?.graph?._nodes || [];
}

function findEditableControls() {
  const nodes = getCanvasNodes();
  const prompts = [];
  const models = [];
  let sampler = null;

  for (const node of nodes) {
    const t = String(node.type || "");
    const widgets = node.widgets || [];
    if (t.includes("CLIPTextEncode") || t.includes("Prompt")) {
      const w = widgets.find((x) => typeof x.value === "string");
      if (w) prompts.push({ node, widget: w });
    }
    if (t.includes("UNETLoader") || t.includes("CheckpointLoader")) {
      const w = widgets.find((x) => x.name === "unet_name" || x.name === "ckpt_name");
      if (w) models.push({ node, widget: w });
    }
    if (!sampler && t.toLowerCase().includes("sampler")) {
      sampler = node;
    }
  }
  return { prompts, models, sampler };
}

app.registerExtension({
  name: "CloudDrive.Studio",
  async setup() {
    injectStyles();

    let autoSyncDrive = true;

    // Automatically archive outputs to Google Drive whenever ComfyUI finishes a node execution
    api.addEventListener("executed", async () => {
      if (!autoSyncDrive) return;
      try {
        await fetch("/cloud_studio/sync_outputs", { method: "POST" });
      } catch {
        // non-blocking background sync
      }
    });

    const bar = document.createElement("div");
    bar.id = "cd-studio-bar";
    bar.innerHTML = `
      <span style="font-size:12px;font-weight:700;padding:0 6px;color:#67e8f9;">☁️ ComfyUI Cloud</span>
      <button class="cd-btn cd-btn-primary" id="cd-open-quick">✨ 极简控制</button>
      <button class="cd-btn" id="cd-open-templates">⚡ 模板</button>
      <button class="cd-btn" id="cd-open-weights">⬇️ 权重</button>
      <button class="cd-btn" id="cd-open-drive">📁 Drive 预览</button>
    `;
    document.body.appendChild(bar);

    const backdrop = document.createElement("div");
    backdrop.id = "cd-drawer-backdrop";
    backdrop.innerHTML = `<div id="cd-drawer"></div>`;
    document.body.appendChild(backdrop);

    const drawer = backdrop.querySelector("#cd-drawer");
    let pollTimer = null;

    const closeDrawer = () => {
      backdrop.style.display = "none";
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) closeDrawer();
    });

    // 1. Dynamic Quick Control Drawer (syncs live with WHATEVER ComfyUI graph is open)
    const openQuickStudio = () => {
      backdrop.style.display = "flex";
      const { prompts, models, sampler } = findEditableControls();
      const firstPrompt = prompts[0]?.widget?.value || "";
      const firstModel = models[0]?.widget?.value || "";
      const modelOptions = models[0]?.widget?.options?.values || [];
      const stepsWidget = sampler?.widgets?.find((w) => w.name === "steps");
      const seedWidget = sampler?.widgets?.find((w) => w.name === "seed");

      drawer.innerHTML = `
        <div class="cd-row" style="margin-bottom:14px;">
          <div>
            <div style="font-size:16px;font-weight:700;">✨ 极简控制抽屉（同步当前画布）</div>
            <div style="font-size:11px;color:#94a3b8;">自动识别画布里的提示词、权重与采样器，直接调用原版 Queue Prompt</div>
          </div>
          <button class="cd-btn" id="cd-close">关闭</button>
        </div>
        <div class="cd-card">
          ${
            models[0]
              ? `<label class="cd-label">当前画布权重 (${models[0].node.type})</label>
                 <select id="cd-q-model" class="cd-select">
                   ${(modelOptions.length ? modelOptions : [firstModel])
                     .map(
                       (opt) =>
                         `<option value="${opt}" ${opt === firstModel ? "selected" : ""}>${opt}</option>`
                     )
                     .join("")}
                 </select>`
              : `<div style="font-size:11px;color:#94a3b8;">当前画布未检测到权重加载节点（可在「⚡ 模板」一键加载 MiniMax H3）。</div>`
          }
          <label class="cd-label">正向提示词</label>
          <textarea id="cd-q-prompt" rows="5" class="cd-textarea" placeholder="输入画面运动与音效描述...">${firstPrompt}</textarea>
          <div class="cd-row" style="margin-top:8px;">
            <div style="flex:1;">
              <label class="cd-label">采样步数 (Steps)</label>
              <input id="cd-q-steps" type="number" class="cd-input" value="${stepsWidget?.value ?? 20}" min="1" max="80" />
            </div>
            <div style="flex:1;">
              <label class="cd-label">种子 (Seed)</label>
              <input id="cd-q-seed" type="number" class="cd-input" value="${seedWidget?.value ?? Math.floor(Math.random() * 999999)}" />
            </div>
          </div>
          <button class="cd-btn cd-btn-primary" id="cd-q-run" style="width:100%;margin-top:14px;padding:10px;">
            🚀 写入画布并立即执行 (Queue Prompt)
          </button>
        </div>
        <label class="cd-card" style="display:flex;align-items:center;gap:8px;font-size:12px;cursor:pointer;">
          <input id="cd-auto-sync" type="checkbox" ${autoSyncDrive ? "checked" : ""} />
          每次 ComfyUI 渲染完成后自动备份输出到 Google Drive
        </label>
      `;

      drawer.querySelector("#cd-close").onclick = closeDrawer;
      drawer.querySelector("#cd-auto-sync").onchange = (e) => {
        autoSyncDrive = e.target.checked;
      };
      drawer.querySelector("#cd-q-run").onclick = () => {
        if (prompts[0]) prompts[0].widget.value = drawer.querySelector("#cd-q-prompt").value;
        const mSel = drawer.querySelector("#cd-q-model");
        if (models[0] && mSel) models[0].widget.value = mSel.value;
        if (stepsWidget) stepsWidget.value = Number(drawer.querySelector("#cd-q-steps").value);
        if (seedWidget) seedWidget.value = Number(drawer.querySelector("#cd-q-seed").value);
        app.graph?.setDirtyCanvas(true, true);
        app.queuePrompt(0, 1);
        closeDrawer();
      };
    };

    // 2. Native ComfyUI Template Loader (loads directly onto real ComfyUI canvas)
    const openTemplates = () => {
      backdrop.style.display = "flex";
      drawer.innerHTML = `
        <div class="cd-row" style="margin-bottom:14px;">
          <div>
            <div style="font-size:16px;font-weight:700;">⚡ 一键加载 ComfyUI 原生工作流模板</div>
            <div style="font-size:11px;color:#94a3b8;">直接加载到当前 ComfyUI 画布，加载后可自由增删节点、接 LoRA / ControlNet</div>
          </div>
          <button class="cd-btn" id="cd-close">关闭</button>
        </div>
        ${Object.entries(NATIVE_TEMPLATES)
          .map(
            ([key, tpl]) => `
            <div class="cd-card cd-row">
              <div>
                <div style="font-size:13px;font-weight:700;">${tpl.label}</div>
                <div style="font-size:11px;color:#94a3b8;margin-top:4px;">${tpl.desc}</div>
              </div>
              <button class="cd-btn cd-btn-primary" data-tpl="${key}">加载到画布</button>
            </div>
          `
          )
          .join("")}
      `;
      drawer.querySelector("#cd-close").onclick = closeDrawer;
      drawer.querySelectorAll("[data-tpl]").forEach((btn) => {
        btn.onclick = async () => {
          const tpl = NATIVE_TEMPLATES[btn.getAttribute("data-tpl")];
          if (tpl?.graph) {
            await app.loadGraphData(structuredClone(tpl.graph));
            closeDrawer();
          }
        };
      });
    };

    // 3. Weight Downloader Drawer
    const renderDownloadTasks = async () => {
      const box = drawer.querySelector("#cd-dl-list");
      if (!box) return;
      try {
        const res = await fetch("/cloud_studio/downloads");
        const data = await res.json();
        if (!data.tasks?.length) {
          box.innerHTML = `<div style="font-size:11px;color:#64748b;">暂无下载任务</div>`;
          return;
        }
        box.innerHTML = data.tasks
          .map(
            (t) => `
            <div class="cd-card" style="padding:10px;margin-bottom:8px;">
              <div class="cd-row">
                <span style="font-size:12px;font-weight:600;">${t.filename}</span>
                <span class="cd-badge">${t.status} · ${t.progress}%</span>
              </div>
              <div style="font-size:10px;color:#94a3b8;margin-top:4px;word-break:break-all;">${t.message}</div>
            </div>
          `
          )
          .join("");
      } catch {
        // ignore
      }
    };

    const startWeightDownload = async (url, filename, folder, saveToDrive) => {
      await fetch("/cloud_studio/download_weight", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, filename, folder, saveToDrive }),
      });
      await renderDownloadTasks();
    };

    const openWeightDownloader = () => {
      backdrop.style.display = "flex";
      drawer.innerHTML = `
        <div class="cd-row" style="margin-bottom:14px;">
          <div>
            <div style="font-size:16px;font-weight:700;">⬇️ 自定义权重下载器</div>
            <div style="font-size:11px;color:#94a3b8;">aria2c 高速下载到 Google Drive 或 ComfyUI models 目录</div>
          </div>
          <button class="cd-btn" id="cd-close">关闭</button>
        </div>
        <div class="cd-card">
          <label class="cd-label">权重直链 URL (Hugging Face / Civitai)</label>
          <input id="cd-dl-url" class="cd-input" placeholder="https://huggingface.co/.../resolve/main/model.safetensors" />
          <div class="cd-row">
            <div style="flex:1;">
              <label class="cd-label">保存文件名</label>
              <input id="cd-dl-name" class="cd-input" placeholder="留空自动识别" />
            </div>
            <div style="flex:1;">
              <label class="cd-label">目标目录</label>
              <select id="cd-dl-folder" class="cd-select">
                <option value="diffusion_models">diffusion_models</option>
                <option value="checkpoints">checkpoints</option>
                <option value="text_encoders">text_encoders</option>
                <option value="vae">vae</option>
                <option value="loras">loras</option>
                <option value="controlnet">controlnet</option>
              </select>
            </div>
          </div>
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;margin-top:10px;color:#cbd5e1;">
            <input id="cd-dl-drive" type="checkbox" checked /> 保存到 Google Drive (持久化不丢失)
          </label>
          <div class="cd-row" style="margin-top:12px;">
            <button class="cd-btn cd-btn-primary" id="cd-dl-go" style="flex:1;padding:8px;">开始后台下载</button>
            <button class="cd-btn" id="cd-refresh-nodes">刷新节点权重列表</button>
          </div>
        </div>
        <div style="font-size:12px;font-weight:600;margin:12px 0 8px;">一键下载常用预设权重</div>
        ${WEIGHT_PRESETS.map(
          (p, idx) => `
          <div class="cd-card cd-row" style="padding:10px;">
            <div style="min-width:0;">
              <div style="font-size:12px;font-weight:600;">${p.name}</div>
              <div style="font-size:10px;color:#94a3b8;font-family:monospace;">models/${p.folder}/${p.filename} · ${p.size}</div>
            </div>
            <button class="cd-btn" data-preset="${idx}">下载</button>
          </div>
        `
        ).join("")}
        <div style="font-size:12px;font-weight:600;margin:12px 0 8px;">下载进度</div>
        <div id="cd-dl-list"></div>
      `;

      drawer.querySelector("#cd-close").onclick = closeDrawer;
      drawer.querySelector("#cd-refresh-nodes").onclick = () => app.refreshComboInNodes?.();
      drawer.querySelector("#cd-dl-go").onclick = () => {
        startWeightDownload(
          drawer.querySelector("#cd-dl-url").value,
          drawer.querySelector("#cd-dl-name").value,
          drawer.querySelector("#cd-dl-folder").value,
          drawer.querySelector("#cd-dl-drive").checked
        );
      };
      drawer.querySelectorAll("[data-preset]").forEach((btn) => {
        btn.onclick = () => {
          const p = WEIGHT_PRESETS[Number(btn.getAttribute("data-preset"))];
          startWeightDownload(p.url, p.filename, p.folder, drawer.querySelector("#cd-dl-drive").checked);
        };
      });

      renderDownloadTasks();
      pollTimer = setInterval(renderDownloadTasks, 2500);
    };

    // 4. Google Drive Gallery & Video Preview Drawer
    const loadDriveGallery = async () => {
      const statusEl = drawer.querySelector("#cd-drive-status");
      const listEl = drawer.querySelector("#cd-drive-list");
      try {
        const [stRes, filesRes] = await Promise.all([
          fetch("/cloud_studio/status"),
          fetch("/cloud_studio/drive/files?subdir=outputs"),
        ]);
        const st = await stRes.json();
        const fl = await filesRes.json();
        statusEl.innerHTML = st.driveMounted
          ? `✅ Google Drive 已挂载 (${st.driveRoot}) · 可用空间 ${st.diskFreeGb} GB`
          : `⚠️ 尚未检测到 Google Drive 挂载`;

        if (!fl.files?.length) {
          listEl.innerHTML = `<div class="cd-card" style="font-size:12px;color:#94a3b8;">Google Drive outputs 目录暂无成品，点击上方「同步输出到 Drive」即可归档预览。</div>`;
          return;
        }
        listEl.innerHTML = fl.files
          .map(
            (f) => `
            <div class="cd-card">
              <div class="cd-row">
                <span style="font-size:12px;font-weight:600;word-break:break-all;">${f.name}</span>
                <span class="cd-badge">${f.sizeMb} MB</span>
              </div>
              ${
                f.mediaType === "video"
                  ? `<video class="cd-video" src="${f.previewUrl}" controls playsinline></video>`
                  : f.mediaType === "image"
                  ? `<img class="cd-video" src="${f.previewUrl}" alt="${f.name}" />`
                  : ""
              }
              <div style="font-size:10px;color:#64748b;margin-top:6px;font-family:monospace;">${f.fullPath}</div>
            </div>
          `
          )
          .join("");
      } catch {
        statusEl.textContent = "加载 Google Drive 状态失败";
      }
    };

    const openDriveGallery = () => {
      backdrop.style.display = "flex";
      drawer.innerHTML = `
        <div class="cd-row" style="margin-bottom:14px;">
          <div>
            <div style="font-size:16px;font-weight:700;">📁 Google Drive 成品画廊与视频预览</div>
            <div id="cd-drive-status" style="font-size:11px;color:#94a3b8;">正在检查 Google Drive...</div>
          </div>
          <button class="cd-btn" id="cd-close">关闭</button>
        </div>
        <div class="cd-row" style="margin-bottom:12px;">
          <button class="cd-btn cd-btn-primary" id="cd-sync-btn" style="flex:1;padding:8px;">
            🔄 同步 ComfyUI 最新输出到 Google Drive
          </button>
          <button class="cd-btn" id="cd-reload-drive">刷新</button>
        </div>
        <div id="cd-drive-list"></div>
      `;
      drawer.querySelector("#cd-close").onclick = closeDrawer;
      drawer.querySelector("#cd-reload-drive").onclick = loadDriveGallery;
      drawer.querySelector("#cd-sync-btn").onclick = async () => {
        await fetch("/cloud_studio/sync_outputs", { method: "POST" });
        await loadDriveGallery();
      };
      loadDriveGallery();
    };

    bar.querySelector("#cd-open-quick").onclick = openQuickStudio;
    bar.querySelector("#cd-open-templates").onclick = openTemplates;
    bar.querySelector("#cd-open-weights").onclick = openWeightDownloader;
    bar.querySelector("#cd-open-drive").onclick = openDriveGallery;
  },
});
