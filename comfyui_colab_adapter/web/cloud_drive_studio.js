/**
 * ComfyUI Cloud — Native ComfyUI Frontend Mod ("魔改不重构")
 * Loaded natively by ComfyUI via WEB_DIRECTORY = "./web".
 *
 * Turns original ComfyUI into ComfyUI Cloud without replacing ComfyUI's flexible canvas:
 * 1. Live Colab Resource Bar & Control Drawer:
 *    - Real-time GPU util %, VRAM used/total, GPU temp, System RAM, Colab SSD & Google Drive space
 *    - 1-click Free VRAM / Unload Models, Interrupt execution, Clear Queue
 * 2. Universal Weight & GGUF Module (NO hardcoded lock-in):
 *    - Download ANY third-party distilled .gguf / .safetensors / .ckpt / LoRA from HF / Civitai / URL
 *    - Auto-detects .gguf format and suggests unet / diffusion_models / text_encoders
 *    - Scan & delete weights across Google Drive & Colab SSD + 1-click refresh ComfyUI node dropdowns
 * 3. Dynamic Quick Control & Optional Starter Templates (GGUF / MiniMax H3 / I2I)
 * 4. Google Drive Gallery with inline HTML5 <video controls> & <img> preview + auto-sync
 */

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

// Purely optional starter shortcuts — user can paste ANY HF/Civitai/GGUF URL freely
const OPTIONAL_EXAMPLES = [
  {
    label: "MiniMax-H3 (INT8-ConvRot)",
    folder: "diffusion_models",
    filename: "minimax_h3_int8_convrot.safetensors",
    url: "https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/split_files/diffusion_models/minimax_h3_int8_convrot.safetensors",
  },
  {
    label: "MiniMax-H3 (GGUF Q4 示例)",
    folder: "unet",
    filename: "minimax_h3_q4_k_m.gguf",
    url: "https://huggingface.co/Abiray/Minimax-H3-nvfp4-INT4-INT8-Convrot/resolve/main/minimax_h3_q4_k_m.gguf",
  },
  {
    label: "Wan 2.2 14B (FP8)",
    folder: "diffusion_models",
    filename: "wan2.2_t2v_14B_fp8.safetensors",
    url: "https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/split_files/diffusion_models/wan2.2_t2v_14B_fp8.safetensors",
  },
];

function injectStyles() {
  if (document.getElementById("cd-studio-style")) return;
  const style = document.createElement("style");
  style.id = "cd-studio-style";
  style.textContent = `
    #cd-studio-bar {
      position: fixed; top: 10px; right: 16px; z-index: 9990;
      display: flex; align-items: center; gap: 6px;
      background: rgba(11, 14, 22, 0.94); backdrop-filter: blur(12px);
      border: 1px solid rgba(255,255,255,0.14); border-radius: 999px;
      padding: 6px 10px; box-shadow: 0 10px 30px rgba(0,0,0,0.5);
      font-family: Inter, system-ui, sans-serif; color: #f1f5f9;
    }
    .cd-pill-stat {
      font-size: 11px; font-family: monospace; color: #94a3b8;
      background: rgba(255,255,255,0.05); padding: 4px 10px; border-radius: 999px;
      cursor: pointer; border: 1px solid rgba(255,255,255,0.08);
    }
    .cd-pill-stat:hover { border-color: rgba(34,211,238,0.5); color: #e2e8f0; }
    .cd-btn {
      border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.05);
      color: #e2e8f0; border-radius: 999px; padding: 5px 11px; font-size: 12px;
      font-weight: 600; cursor: pointer; transition: all .15s ease;
    }
    .cd-btn:hover { background: rgba(255,255,255,0.14); color: #fff; }
    .cd-btn-primary {
      background: linear-gradient(90deg, #22d3ee, #6366f1); color: #090b10; border: none;
    }
    .cd-btn-danger {
      background: rgba(244, 63, 94, 0.16); color: #fda4af; border-color: rgba(244, 63, 94, 0.35);
    }
    #cd-drawer-backdrop {
      position: fixed; inset: 0; z-index: 9995; background: rgba(0,0,0,0.58);
      backdrop-filter: blur(4px); display: none; justify-content: flex-end;
      font-family: Inter, system-ui, sans-serif; color: #f1f5f9;
    }
    #cd-drawer {
      width: 540px; max-width: 96vw; height: 100%; background: #0d111b;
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
    .cd-bar-track {
      width: 100%; height: 7px; border-radius: 999px; background: rgba(255,255,255,0.08);
      overflow: hidden; margin-top: 6px;
    }
    .cd-bar-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #22d3ee, #818cf8); transition: width .3s; }
    .cd-video { width: 100%; border-radius: 10px; background: #000; margin-top: 8px; max-height: 260px; }
  `;
  document.head.appendChild(style);
}

function findEditableControls() {
  const nodes = app?.graph?._nodes || [];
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
    // Supports standard UNETLoader, CheckpointLoaderSimple, AND ComfyUI-GGUF (UnetLoaderGGUF / CLIPLoaderGGUF)
    if (t.includes("Loader") || t.includes("GGUF")) {
      const w = widgets.find((x) =>
        ["unet_name", "ckpt_name", "clip_name", "model_name"].includes(x.name)
      );
      if (w) models.push({ node, widget: w });
    }
    if (!sampler && t.toLowerCase().includes("sampler")) {
      sampler = node;
    }
  }
  return { prompts, models, sampler };
}

app.registerExtension({
  name: "ComfyUI.Cloud.Console",
  async setup() {
    injectStyles();

    let autoSyncDrive = true;

    api.addEventListener("executed", async () => {
      if (!autoSyncDrive) return;
      try {
        await fetch("/cloud_studio/sync_outputs", { method: "POST" });
      } catch {
        // non-blocking
      }
    });

    const bar = document.createElement("div");
    bar.id = "cd-studio-bar";
    bar.innerHTML = `
      <span style="font-size:12px;font-weight:700;padding:0 6px;color:#67e8f9;">☁️ ComfyUI Cloud</span>
      <span class="cd-pill-stat" id="cd-live-stat" title="点击打开 Colab 资源监控与分配控制">GPU 读取中...</span>
      <button class="cd-btn cd-btn-primary" id="cd-open-quick">✨ 极简控制</button>
      <button class="cd-btn" id="cd-open-weights">⬇️ 权重 / GGUF</button>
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

    // Live top-bar Colab GPU/VRAM ticker (delayed 5s so first paint is never delayed; pauses when tab hidden)
    const refreshTopBarStats = async () => {
      if (document.hidden) return;
      try {
        const res = await fetch("/cloud_studio/resources");
        const st = await res.json();
        const el = bar.querySelector("#cd-live-stat");
        if (st.gpu?.available) {
          el.textContent = `${st.gpu.name.replace("NVIDIA ", "")} · VRAM ${st.gpu.vramUsedGb}/${st.gpu.vramTotalGb}GB (${st.gpu.utilPercent}%)`;
        } else {
          el.textContent = `RAM ${st.ram?.usedGb || 0}/${st.ram?.totalGb || 0}GB`;
        }
      } catch {
        // ignore
      }
    };
    setTimeout(() => {
      refreshTopBarStats();
      setInterval(refreshTopBarStats, 15000);
    }, 5000);

    // 1. Colab Resource Monitor & Runtime Control Drawer
    const renderResourcePanel = async () => {
      const box = drawer.querySelector("#cd-res-body");
      if (!box) return;
      try {
        const res = await fetch("/cloud_studio/resources");
        const st = await res.json();
        box.innerHTML = `
          <div class="cd-card">
            <div class="cd-row">
              <span style="font-size:13px;font-weight:700;">🎮 GPU 显存与算力</span>
              <span class="cd-badge">${st.gpu.available ? `${st.gpu.name} · ${st.gpu.tempC}°C` : "无 GPU"}</span>
            </div>
            <div class="cd-row" style="font-size:11px;color:#cbd5e1;margin-top:8px;">
              <span>VRAM: ${st.gpu.vramUsedGb} / ${st.gpu.vramTotalGb} GB (${st.gpu.vramPercent}%)</span>
              <span>GPU 利用率: ${st.gpu.utilPercent}%</span>
            </div>
            <div class="cd-bar-track"><div class="cd-bar-fill" style="width:${st.gpu.vramPercent}%"></div></div>
          </div>

          <div class="cd-card">
            <div class="cd-row">
              <span style="font-size:13px;font-weight:700;">🧠 系统内存 (Colab RAM)</span>
              <span class="cd-badge">${st.ram.usedGb} / ${st.ram.totalGb} GB (${st.ram.percent}%)</span>
            </div>
            <div class="cd-bar-track"><div class="cd-bar-fill" style="width:${st.ram.percent}%"></div></div>
          </div>

          <div class="cd-card">
            <div class="cd-row">
              <span style="font-size:13px;font-weight:700;">💾 存储空间分配</span>
              <span class="cd-badge">${st.ggufSupport ? "GGUF 模组已就绪" : "标准 ComfyUI"}</span>
            </div>
            <div style="font-size:11px;color:#cbd5e1;margin-top:8px;">
              Colab 本地盘 (${st.localDisk.path}): 已用 ${st.localDisk.usedGb} GB / 剩余 <b>${st.localDisk.freeGb} GB</b>
            </div>
            <div class="cd-bar-track"><div class="cd-bar-fill" style="width:${st.localDisk.percent}%"></div></div>
            <div style="font-size:11px;color:#cbd5e1;margin-top:10px;">
              ${
                st.driveMounted && st.driveDisk
                  ? `Google Drive (${st.driveRoot}): 剩余 <b>${st.driveDisk.freeGb} GB</b> / 总计 ${st.driveDisk.totalGb} GB`
                  : "⚠️ Google Drive 尚未挂载"
              }
            </div>
          </div>
        `;
      } catch {
        box.innerHTML = `<div class="cd-card">无法获取资源数据</div>`;
      }
    };

    const openResourcesDrawer = () => {
      backdrop.style.display = "flex";
      drawer.innerHTML = `
        <div class="cd-row" style="margin-bottom:14px;">
          <div>
            <div style="font-size:16px;font-weight:700;">📊 Colab 资源监控与分配控制</div>
            <div style="font-size:11px;color:#94a3b8;">实时查看 GPU/VRAM/RAM/Drive 使用情况，一键卸载显存或中断任务</div>
          </div>
          <button class="cd-btn" id="cd-close">关闭</button>
        </div>
        <div class="cd-row" style="margin-bottom:12px;">
          <button class="cd-btn cd-btn-primary" id="cd-free-vram" style="flex:1;padding:8px;">🧹 释放全部显存 (Unload)</button>
          <button class="cd-btn cd-btn-danger" id="cd-interrupt" style="padding:8px 14px;">⏹ 中断当前任务</button>
        </div>
        <div id="cd-res-body"></div>
      `;
      drawer.querySelector("#cd-close").onclick = closeDrawer;
      drawer.querySelector("#cd-free-vram").onclick = async () => {
        await fetch("/cloud_studio/vram/free", { method: "POST" });
        await renderResourcePanel();
        await refreshTopBarStats();
      };
      drawer.querySelector("#cd-interrupt").onclick = async () => {
        await fetch("/interrupt", { method: "POST" });
        await renderResourcePanel();
      };
      renderResourcePanel();
      pollTimer = setInterval(renderResourcePanel, 3000);
    };

    // 2. Dynamic Quick Control Drawer (works with ANY model / GGUF / I2I graph on canvas)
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
            <div style="font-size:16px;font-weight:700;">✨ 极简控制（动态适配当前画布）</div>
            <div style="font-size:11px;color:#94a3b8;">自动兼容标准模型与第三方蒸馏 GGUF 节点 (UnetLoaderGGUF)</div>
          </div>
          <button class="cd-btn" id="cd-close">关闭</button>
        </div>
        <div class="cd-card">
          ${
            models[0]
              ? `<label class="cd-label">当前画布权重节点 (${models[0].node.type})</label>
                 <select id="cd-q-model" class="cd-select">
                   ${(modelOptions.length ? modelOptions : [firstModel])
                     .map((opt) => `<option value="${opt}" ${opt === firstModel ? "selected" : ""}>${opt}</option>`)
                     .join("")}
                 </select>`
              : `<div style="font-size:11px;color:#94a3b8;">在原版画布拖入任意模型加载节点（UNETLoader / UnetLoaderGGUF / CheckpointLoader）即可自动同步。</div>`
          }
          <label class="cd-label">正向提示词</label>
          <textarea id="cd-q-prompt" rows="5" class="cd-textarea">${firstPrompt}</textarea>
          <div class="cd-row" style="margin-top:8px;">
            <div style="flex:1;">
              <label class="cd-label">Steps</label>
              <input id="cd-q-steps" type="number" class="cd-input" value="${stepsWidget?.value ?? 20}" min="1" max="80" />
            </div>
            <div style="flex:1;">
              <label class="cd-label">Seed</label>
              <input id="cd-q-seed" type="number" class="cd-input" value="${seedWidget?.value ?? Math.floor(Math.random() * 999999)}" />
            </div>
          </div>
          <button class="cd-btn cd-btn-primary" id="cd-q-run" style="width:100%;margin-top:14px;padding:10px;">
            🚀 写入画布并执行 (Queue Prompt)
          </button>
        </div>
        <label class="cd-card" style="display:flex;align-items:center;gap:8px;font-size:12px;cursor:pointer;">
          <input id="cd-auto-sync" type="checkbox" ${autoSyncDrive ? "checked" : ""} />
          每次渲染完成后自动归档到 Google Drive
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

    // 3. Universal Weight & GGUF Module (zero hardcoded lock-in)
    const renderWeightManagerLists = async () => {
      const dlBox = drawer.querySelector("#cd-dl-list");
      const instBox = drawer.querySelector("#cd-installed-list");
      if (!dlBox || !instBox) return;
      try {
        const [dlRes, scanRes] = await Promise.all([
          fetch("/cloud_studio/downloads"),
          fetch("/cloud_studio/models/scan"),
        ]);
        const dlData = await dlRes.json();
        const scanData = await scanRes.json();

        dlBox.innerHTML = dlData.tasks?.length
          ? dlData.tasks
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
              .join("")
          : `<div style="font-size:11px;color:#64748b;">暂无进行中的下载任务</div>`;

        instBox.innerHTML = scanData.models?.length
          ? scanData.models
              .map(
                (m) => `
                <div class="cd-card cd-row" style="padding:10px;margin-bottom:8px;">
                  <div style="min-width:0;">
                    <div style="font-size:12px;font-weight:600;word-break:break-all;">${m.name}</div>
                    <div style="font-size:10px;color:#94a3b8;font-family:monospace;">
                      [${m.format}] ${m.location === "gdrive" ? "Google Drive" : "Colab SSD"} · models/${m.folder} · ${m.sizeGb} GB
                    </div>
                  </div>
                  <button class="cd-btn cd-btn-danger" data-del-loc="${m.location}" data-del-rel="${m.relPath}">删除</button>
                </div>
              `
              )
              .join("")
          : `<div style="font-size:11px;color:#64748b;">未扫描到已下载权重，请在上方粘贴任意 GGUF / safetensors 直链下载。</div>`;

        instBox.querySelectorAll("[data-del-rel]").forEach((btn) => {
          btn.onclick = async () => {
            await fetch("/cloud_studio/models/delete", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                location: btn.getAttribute("data-del-loc"),
                relPath: btn.getAttribute("data-del-rel"),
              }),
            });
            await renderWeightManagerLists();
            app.refreshComboInNodes?.();
          };
        });
      } catch {
        // ignore
      }
    };

    const startDownload = async (url, filename, folder, saveToDrive, hfToken) => {
      if (!url.trim()) return;
      await fetch("/cloud_studio/download_weight", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, filename, folder, saveToDrive, hfToken }),
      });
      await renderWeightManagerLists();
    };

    const openWeightDownloader = () => {
      backdrop.style.display = "flex";
      drawer.innerHTML = `
        <div class="cd-row" style="margin-bottom:14px;">
          <div>
            <div style="font-size:16px;font-weight:700;">⬇️ 通用权重与第三方 GGUF 模组</div>
            <div style="font-size:11px;color:#94a3b8;">不锁死任何模型：支持任意 .gguf / .safetensors / .ckpt / LoRA 直链下载与管理</div>
          </div>
          <button class="cd-btn" id="cd-close">关闭</button>
        </div>
        <div class="cd-card">
          <label class="cd-label">任意权重下载 URL (Hugging Face / Civitai / 第三方蒸馏 GGUF)</label>
          <input id="cd-dl-url" class="cd-input" placeholder="https://huggingface.co/.../resolve/main/xxx-Q4_K_M.gguf" />
          <div class="cd-row">
            <div style="flex:1;">
              <label class="cd-label">保存文件名（留空自动识别）</label>
              <input id="cd-dl-name" class="cd-input" placeholder="自动识别 .gguf / .safetensors" />
            </div>
            <div style="flex:1;">
              <label class="cd-label">目标 ComfyUI 目录</label>
              <select id="cd-dl-folder" class="cd-select">
                <option value="unet">unet (GGUF 推荐)</option>
                <option value="diffusion_models">diffusion_models</option>
                <option value="checkpoints">checkpoints</option>
                <option value="text_encoders">text_encoders (GGUF/FP8 CLIP)</option>
                <option value="vae">vae</option>
                <option value="loras">loras</option>
                <option value="controlnet">controlnet</option>
                <option value="upscale_models">upscale_models</option>
              </select>
            </div>
          </div>
          <label class="cd-label">Hugging Face Token（可选，仅私有/受限仓库需要）</label>
          <input id="cd-dl-token" type="password" class="cd-input" placeholder="hf_...（公开权重留空）" />
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;margin-top:10px;color:#cbd5e1;">
            <input id="cd-dl-drive" type="checkbox" checked /> 保存到 Google Drive（重启 Colab 不丢失）
          </label>
          <div class="cd-row" style="margin-top:12px;">
            <button class="cd-btn cd-btn-primary" id="cd-dl-go" style="flex:1;padding:8px;">开始下载</button>
            <button class="cd-btn" id="cd-refresh-nodes">刷新节点列表</button>
          </div>
          <div style="margin-top:10px;display:flex;flex-wrap:wrap;gap:6px;">
            ${OPTIONAL_EXAMPLES.map(
              (ex, i) =>
                `<button class="cd-btn" style="font-size:10px;padding:3px 8px;" data-ex="${i}">填入示例: ${ex.label}</button>`
            ).join("")}
          </div>
        </div>

        <div style="font-size:12px;font-weight:600;margin:10px 0 6px;">下载任务队列</div>
        <div id="cd-dl-list"></div>

        <div style="font-size:12px;font-weight:600;margin:14px 0 6px;">已扫描到的全部权重（Google Drive + Colab SSD）</div>
        <div id="cd-installed-list"></div>
      `;

      drawer.querySelector("#cd-close").onclick = closeDrawer;
      drawer.querySelector("#cd-refresh-nodes").onclick = () => app.refreshComboInNodes?.();

      // Auto-select unet folder when user pastes a .gguf URL
      drawer.querySelector("#cd-dl-url").addEventListener("input", (e) => {
        if (String(e.target.value).toLowerCase().includes(".gguf")) {
          drawer.querySelector("#cd-dl-folder").value = "unet";
        }
      });

      drawer.querySelectorAll("[data-ex]").forEach((btn) => {
        btn.onclick = () => {
          const ex = OPTIONAL_EXAMPLES[Number(btn.getAttribute("data-ex"))];
          drawer.querySelector("#cd-dl-url").value = ex.url;
          drawer.querySelector("#cd-dl-name").value = ex.filename;
          drawer.querySelector("#cd-dl-folder").value = ex.folder;
        };
      });

      drawer.querySelector("#cd-dl-go").onclick = () => {
        startDownload(
          drawer.querySelector("#cd-dl-url").value,
          drawer.querySelector("#cd-dl-name").value,
          drawer.querySelector("#cd-dl-folder").value,
          drawer.querySelector("#cd-dl-drive").checked,
          drawer.querySelector("#cd-dl-token").value
        );
      };

      renderWeightManagerLists();
      pollTimer = setInterval(renderWeightManagerLists, 2500);
    };

    // 4. Google Drive Gallery & Video Preview Drawer
    const loadDriveGallery = async () => {
      const listEl = drawer.querySelector("#cd-drive-list");
      try {
        const res = await fetch("/cloud_studio/drive/files?subdir=outputs");
        const fl = await res.json();
        if (!fl.files?.length) {
          listEl.innerHTML = `<div class="cd-card" style="font-size:12px;color:#94a3b8;">Google Drive outputs 目录暂无成品，点击上方同步按钮即可归档预览。</div>`;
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
        listEl.innerHTML = `<div class="cd-card">加载 Google Drive 目录失败</div>`;
      }
    };

    const openDriveGallery = () => {
      backdrop.style.display = "flex";
      drawer.innerHTML = `
        <div class="cd-row" style="margin-bottom:14px;">
          <div>
            <div style="font-size:16px;font-weight:700;">📁 Google Drive 成品画廊与视频预览</div>
            <div style="font-size:11px;color:#94a3b8;">直接播放 Google Drive 中的输出视频与图片</div>
          </div>
          <button class="cd-btn" id="cd-close">关闭</button>
        </div>
        <div class="cd-row" style="margin-bottom:12px;">
          <button class="cd-btn cd-btn-primary" id="cd-sync-btn" style="flex:1;padding:8px;">🔄 同步最新输出到 Google Drive</button>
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

    bar.querySelector("#cd-live-stat").onclick = openResourcesDrawer;
    bar.querySelector("#cd-open-quick").onclick = openQuickStudio;
    bar.querySelector("#cd-open-weights").onclick = openWeightDownloader;
    bar.querySelector("#cd-open-drive").onclick = openDriveGallery;
  },
});
