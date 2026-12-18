import compression from 'compression';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const STUDIO_WEB_DIR = path.join(__dirname, 'studio_web');
const FIREBASE_CONFIG = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'firebase-applet-config.json'), 'utf8')
);

const STATE_FILE = '/tmp/studio_gateway_state.json';
const stateStore = {
  workersByEmail: {},
  latestWorkerEmail: '',
  apiKeys: {}, // apiKey -> { email, createdAt }
  defaultApiKey: '',
};

try {
  if (fs.existsSync(STATE_FILE)) {
    Object.assign(stateStore, JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')));
  }
} catch {
  // ignore
}

if (!stateStore.defaultApiKey) {
  stateStore.defaultApiKey = `sk-studio-${crypto.randomBytes(18).toString('hex')}`;
  stateStore.apiKeys[stateStore.defaultApiKey] = { email: 'default', createdAt: Date.now() };
  persistState();
}

function persistState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(stateStore), 'utf8');
  } catch {
    // ignore
  }
}

function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

function isFreshWorker(w) {
  return Boolean(w && w.backendUrl && Date.now() - Number(w.updatedAt || 0) < 10 * 60 * 1000);
}

function resolveColabBackend(req) {
  // 1. Explicit header or browser cookie
  const fromHeader = String(req.headers['x-colab-backend'] || '').trim().replace(/\/+$/, '');
  const fromCookie = String(parseCookies(req.headers.cookie).colab_backend_url || '').trim().replace(/\/+$/, '');
  const direct = fromHeader || fromCookie;
  if (/^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?$/.test(direct)) {
    return direct;
  }

  // 2. API Key -> mapped user email's fresh Colab worker
  const auth = String(req.headers.authorization || '');
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const apiKey = String(req.headers['x-api-key'] || bearer || '').trim();
  if (apiKey && stateStore.apiKeys[apiKey]) {
    const ownerEmail = stateStore.apiKeys[apiKey].email;
    if (ownerEmail && ownerEmail !== 'default' && isFreshWorker(stateStore.workersByEmail[ownerEmail])) {
      return stateStore.workersByEmail[ownerEmail].backendUrl;
    }
  }

  // 3. Fallback to latest fresh registered Colab worker
  if (stateStore.latestWorkerEmail) {
    const latest = stateStore.workersByEmail[stateStore.latestWorkerEmail];
    if (isFreshWorker(latest)) return latest.backendUrl;
  }
  return '';
}

function isAuthorizedExternalCall(req) {
  // Browser same-origin requests from our own UI pass automatically; external API callers provide Bearer / x-api-key
  const auth = String(req.headers.authorization || '');
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const key = String(req.headers['x-api-key'] || bearer || '').trim();
  if (key && stateStore.apiKeys[key]) return true;
  if (req.headers['x-studio-ui'] === '1') return true;
  return false;
}

async function verifyFirebaseIdToken(idToken) {
  if (!idToken || !FIREBASE_CONFIG?.apiKey) return null;
  try {
    const r = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_CONFIG.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
        signal: AbortSignal.timeout(8000),
      }
    );
    if (!r.ok) return null;
    const data = await r.json();
    const u = data?.users?.[0];
    if (!u?.email) return null;
    return { uid: u.localId, email: String(u.email).toLowerCase(), displayName: u.displayName || u.email };
  } catch {
    return null;
  }
}

async function verifyGoogleAccessToken(accessToken) {
  if (!accessToken) return null;
  try {
    const r = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const data = await r.json();
    if (!data?.email) return null;
    return { email: String(data.email).toLowerCase(), name: data.name || data.email };
  } catch {
    return null;
  }
}

const app = express();
app.use(compression());
app.use(express.json({ limit: '25mb' }));

// CORS for external API consumers
app.use('/api/v1', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key, X-Studio-UI, X-Google-Access-Token');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});
app.use('/v1', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key, X-Studio-UI');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, mode: 'colab-inference-gateway', timestamp: Date.now() });
});

app.get('/api/config', (_req, res) => {
  res.json({
    firebase: {
      apiKey: FIREBASE_CONFIG.apiKey,
      authDomain: FIREBASE_CONFIG.authDomain,
      projectId: FIREBASE_CONFIG.projectId,
      storageBucket: FIREBASE_CONFIG.storageBucket,
      messagingSenderId: FIREBASE_CONFIG.messagingSenderId,
      appId: FIREBASE_CONFIG.appId,
    },
  });
});

// ========================
// API Key & OpenAPI Schema
// ========================
app.get('/api/v1/api-key', (_req, res) => {
  res.json({ ok: true, apiKey: stateStore.defaultApiKey });
});

app.post('/api/v1/api-key/rotate', (_req, res) => {
  const prev = stateStore.defaultApiKey;
  const owner = stateStore.apiKeys[prev]?.email || 'default';
  delete stateStore.apiKeys[prev];
  const next = `sk-studio-${crypto.randomBytes(18).toString('hex')}`;
  stateStore.defaultApiKey = next;
  stateStore.apiKeys[next] = { email: owner, createdAt: Date.now() };
  persistState();
  res.json({ ok: true, apiKey: next });
});

app.get('/api/v1/schema', (req, res) => {
  const baseUrl = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers.host}`;
  res.json({
    name: 'AI Cloud Studio — Colab GPU Inference API',
    baseUrl,
    authHeader: 'Authorization: Bearer <API_KEY>',
    endpoints: [
      {
        method: 'GET',
        path: '/api/v1/status',
        description: '查询当前 Colab GPU 算力、显存、已加载模型与 Google Drive 挂载状态',
        output: { ok: true, connected: true, engine: 'llama', activeModel: 'unsloth/Qwen2.5-VL-7B-Instruct-GGUF:Q4_K_M', gpu: { name: 'Tesla T4', vramUsedGb: 5.4, vramTotalGb: 15.0 } },
      },
      {
        method: 'POST',
        path: '/api/v1/models/load',
        description: '在 Colab GPU 上启动或切换 Hugging Face 量化 GGUF 模型（llama.cpp CUDA，权重缓存于 Google Drive）',
        input: { model: 'unsloth/Qwen2.5-VL-7B-Instruct-GGUF:Q4_K_M', ctxSize: 8192, kvQuant: 'q8_0', flashAttn: true },
        output: { ok: true, engine: 'llama_starting', model: 'unsloth/Qwen2.5-VL-7B-Instruct-GGUF:Q4_K_M' },
      },
      {
        method: 'POST',
        path: '/api/v1/analyze',
        description: '多模态图像 / 文字分析接口（由 Colab GPU llama.cpp 推理）',
        input: { prompt: '请分析这张图片并输出英文生图提示词', imageBase64: 'data:image/png;base64,... (可选)', temperature: 0.6, maxTokens: 1024 },
        output: { ok: true, engine: 'colab-llama.cpp', model: '...', analysis: '...', extractedPrompt: '...' },
      },
      {
        method: 'POST',
        path: '/api/v1/generate',
        description: '图像生成接口（由 Colab GPU diffusers 推理，自动保存至 Google Drive）',
        input: { prompt: 'cinematic neon cyberpunk city, 8k', model: 'stabilityai/sdxl-turbo', width: 512, height: 512, steps: 4 },
        output: { ok: true, engine: 'colab-diffusers', model: '...', imageDataUrl: 'data:image/png;base64,...', savedDrivePath: '/content/drive/MyDrive/AI_Studio/outputs/...' },
      },
      {
        method: 'POST',
        path: '/api/v1/pipeline/run',
        description: '一站式组合流水线：输入图像/文字 → Colab 多模态分析 → Colab 图像生成',
        input: { prompt: '...', imageBase64: '...', runAnalyze: true, runGenerate: true, generateModel: 'stabilityai/sdxl-turbo', width: 512, height: 512, steps: 4 },
        output: { ok: true, analysis: '...', extractedPrompt: '...', imageDataUrl: 'data:image/png;base64,...', savedDrivePath: '...' },
      },
      {
        method: 'POST',
        path: '/v1/chat/completions',
        description: '标准 OpenAI 兼容接口（支持 Vision 图片输入，可直接接入 Dify / n8n / LangChain / OpenAI SDK）',
        input: { model: 'colab-gguf', messages: [{ role: 'user', content: '你好' }], temperature: 0.6 },
        output: { id: 'chatcmpl-...', choices: [{ message: { role: 'assistant', content: '...' } }] },
      },
    ],
  });
});

// ========================
// Colab Worker Auto-Pairing
// ========================
app.post('/api/cloud/colab/register', async (req, res) => {
  const authHeader = String(req.headers.authorization || '');
  const accessToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const user = await verifyGoogleAccessToken(accessToken);
  if (!user) {
    return res.status(401).json({ error: 'Google OAuth 验证失败' });
  }
  const backendUrl = String(req.body?.backendUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?$/.test(backendUrl)) {
    return res.status(400).json({ error: '无效的 backendUrl' });
  }
  const record = {
    backendUrl,
    gpuName: String(req.body?.gpuName || 'Colab GPU'),
    vramTotalGb: Number(req.body?.vramTotalGb || 0),
    driveMounted: Boolean(req.body?.driveMounted),
    updatedAt: Date.now(),
  };
  stateStore.workersByEmail[user.email] = record;
  stateStore.latestWorkerEmail = user.email;
  if (stateStore.defaultApiKey && stateStore.apiKeys[stateStore.defaultApiKey]) {
    stateStore.apiKeys[stateStore.defaultApiKey].email = user.email;
  }
  persistState();
  return res.json({ ok: true, email: user.email, worker: record });
});

app.get('/api/cloud/colab/discover', async (req, res) => {
  const authHeader = String(req.headers.authorization || '');
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const user = await verifyFirebaseIdToken(idToken);
  if (!user) return res.status(401).json({ error: '请先使用 Google 账号登录' });

  const record = stateStore.workersByEmail[user.email] || null;
  const worker = isFreshWorker(record) ? record : null;
  let autoConnected = false;
  if (worker && req.query.autoconnect === '1') {
    const secureFlag = process.env.K_SERVICE ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `colab_backend_url=${encodeURIComponent(worker.backendUrl)}; Path=/; Max-Age=604800; SameSite=Lax${secureFlag}`
    );
    autoConnected = true;
  }
  return res.json({ ok: true, email: user.email, worker, autoConnected });
});

app.post('/api/cloud/backend', (req, res) => {
  const raw = String(req.body?.backendUrl || '').trim().replace(/\/+$/, '');
  if (raw && !/^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?$/.test(raw)) {
    return res.status(400).json({ error: '请输入有效的 https://... 地址' });
  }
  const secureFlag = process.env.K_SERVICE ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `colab_backend_url=${encodeURIComponent(raw)}; Path=/; Max-Age=604800; SameSite=Lax${secureFlag}`
  );
  return res.json({ ok: true, backendUrl: raw });
});

// ========================
// Exposed Public Inference APIs (Colab GPU Powered!)
// ========================
app.get('/api/v1/status', async (req, res) => {
  const backend = resolveColabBackend(req);
  if (!backend) {
    return res.json({
      ok: true,
      connected: false,
      engine: 'offline',
      activeModel: '',
      statusMessage: '等待 Colab GPU 推理节点上线（启动后通过 Google 账号自动配对，无需手动配置）',
      gpu: { available: false, name: '等待 Colab GPU 上线', vramUsedGb: 0, vramTotalGb: 0, vramPercent: 0, utilPercent: 0, tempC: 0 },
      ram: { usedGb: 0, totalGb: 0, percent: 0 },
      driveMounted: false,
      driveDisk: null,
    });
  }
  try {
    const r = await fetch(`${backend}/api/studio/status`, { signal: AbortSignal.timeout(6000) });
    const d = await r.json();
    return res.status(r.status).json({ ...d, connected: true });
  } catch (err) {
    return res.json({
      ok: true,
      connected: false,
      engine: 'offline',
      statusMessage: `Colab GPU 节点离线或正在重连 (${err.message})`,
      gpu: { available: false, name: 'Colab 节点离线', vramUsedGb: 0, vramTotalGb: 0, vramPercent: 0, utilPercent: 0, tempC: 0 },
    });
  }
});

const MODEL_CATALOG = [
  // 1. VLM / LLM (GGUF quantized via llama.cpp)
  { id: 'unsloth/Qwen2.5-VL-7B-Instruct-GGUF:Q4_K_M', name: 'Qwen2.5-VL 7B (Q4_K_M)', category: 'vlm', sizeLabel: '4.7 GB', vramLabel: '8 GB+', desc: '多模态图像+文字分析主力，T4/L4 极速推理' },
  { id: 'unsloth/Qwen3-VL-8B-Instruct-GGUF:Q4_K_M', name: 'Qwen3-VL 8B (Q4_K_M)', category: 'vlm', sizeLabel: '5.1 GB', vramLabel: '10 GB+', desc: '最新一代 Qwen3 视觉多模态分析与提示词提炼' },
  { id: 'unsloth/gemma-3-12b-it-GGUF:Q4_K_M', name: 'Gemma 3 12B IT (Q4_K_M)', category: 'vlm', sizeLabel: '7.3 GB', vramLabel: '12 GB+', desc: 'Google 多模态旗舰，L4 24GB 流畅运行' },
  { id: 'unsloth/MiniCPM-V-2_6-gguf:Q4_K_M', name: 'MiniCPM-V 2.6 (Q4_K_M)', category: 'vlm', sizeLabel: '4.9 GB', vramLabel: '8 GB+', desc: '轻量高精度 OCR 与视频关键帧理解' },
  // 2. Video Generation Models (MiniMax / LTX / Wan)
  { id: 'MiniMaxAI/MiniMax-H3', name: 'MiniMax 视频模型 (H3)', category: 'video', sizeLabel: '14 GB+', vramLabel: '24 GB (L4)', desc: 'MiniMax 高质量视频生成模型（权重自动缓存在云盘）' },
  { id: 'Lightricks/LTX-Video', name: 'LTX-Video (BF16 极速视频)', category: 'video', sizeLabel: '9.5 GB', vramLabel: '16 GB+ (L4 推荐)', desc: 'L4 24GB 实测最快开源视频生成模型，秒出 MP4' },
  { id: 'Wan-AI/Wan2.1-T2V-1.3B-Diffusers', name: 'Wan 2.1 T2V 1.3B', category: 'video', sizeLabel: '5.6 GB', vramLabel: '12 GB+', desc: '通义万相 2.1 轻量文生视频，画质稳定流畅' },
  // 3. Image Generation Models
  { id: 'black-forest-labs/FLUX.1-schnell', name: 'FLUX.1-schnell (BF16)', category: 'image', sizeLabel: '23 GB', vramLabel: '24 GB (L4)', desc: '4 步极速旗舰文生图，L4 24GB 完美适配' },
  { id: 'stabilityai/sdxl-turbo', name: 'SDXL-Turbo (FP16)', category: 'image', sizeLabel: '6.5 GB', vramLabel: '10 GB+', desc: '4 步秒级出图，轻量省显存' },
  { id: 'segmind/SSD-1B', name: 'Segmind SSD-1B', category: 'image', sizeLabel: '4.8 GB', vramLabel: '8 GB+', desc: '蒸馏轻量 SDXL，极速出图' },
];

app.get('/api/v1/models/catalog', (_req, res) => {
  res.json({ ok: true, models: MODEL_CATALOG });
});

// Live Hugging Face Model Search (for Model Manager & external API)
app.get('/api/v1/models/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const category = String(req.query.category || 'all').trim();
  if (!q) return res.json({ ok: true, results: [] });
  try {
    const pipelineTag =
      category === 'video' ? '&pipeline_tag=text-to-video' :
      category === 'image' ? '&pipeline_tag=text-to-image' :
      category === 'vlm' ? '&filter=gguf' : '';
    const url = `https://huggingface.co/api/models?search=${encodeURIComponent(q)}${pipelineTag}&sort=downloads&direction=-1&limit=12`;
    const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) return res.status(r.status).json({ error: `Hugging Face 搜索失败 (${r.status})` });
    const raw = await r.json();
    const results = (Array.isArray(raw) ? raw : []).map((m) => ({
      id: m.id,
      name: m.id.split('/').pop(),
      author: m.id.split('/')[0] || '',
      category:
        m.pipeline_tag === 'text-to-video' || m.pipeline_tag === 'image-to-video' ? 'video' :
        m.pipeline_tag === 'text-to-image' ? 'image' :
        (m.tags || []).includes('gguf') ? 'vlm' : category === 'all' ? 'custom' : category,
      downloads: m.downloads || 0,
      likes: m.likes || 0,
      pipelineTag: m.pipeline_tag || '',
    }));
    return res.json({ ok: true, results });
  } catch (err) {
    return res.status(502).json({ error: `搜索 Hugging Face 失败：${err.message}` });
  }
});

// Google Drive Outputs I/O API (only successful runs are stored; outputs can be streamed & reused as inputs!)
app.get('/api/v1/outputs', async (req, res) => {
  const backend = resolveColabBackend(req);
  if (!backend) return res.json({ ok: true, connected: false, outputs: [] });
  try {
    const r = await fetch(`${backend}/api/studio/outputs`, { signal: AbortSignal.timeout(8000) });
    const d = await r.json();
    return res.status(r.status).json({ ...d, connected: true });
  } catch (err) {
    return res.json({ ok: true, connected: false, outputs: [], error: err.message });
  }
});

app.get('/api/v1/outputs/file', async (req, res) => {
  const backend = resolveColabBackend(req);
  const name = String(req.query.name || '').trim();
  if (!backend || !name) return res.status(404).send('Not found');
  try {
    const upstream = await fetch(`${backend}/api/studio/outputs/file?name=${encodeURIComponent(name)}`, {
      signal: AbortSignal.timeout(30000),
    });
    if (!upstream.ok) return res.status(upstream.status).send('Not found');
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
    const buf = Buffer.from(await upstream.arrayBuffer());
    return res.send(buf);
  } catch {
    return res.status(502).send('Upstream error');
  }
});

app.post('/api/v1/outputs/delete', async (req, res) => {
  if (!isAuthorizedExternalCall(req)) return res.status(401).json({ error: 'Unauthorized' });
  const backend = resolveColabBackend(req);
  if (!backend) return res.status(503).json({ error: 'Colab GPU 节点未在线' });
  try {
    const r = await fetch(`${backend}/api/studio/outputs/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body || {}),
      signal: AbortSignal.timeout(10000),
    });
    return res.status(r.status).json(await r.json());
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

app.post('/api/v1/models/download', async (req, res) => {
  if (!isAuthorizedExternalCall(req)) return res.status(401).json({ error: 'Unauthorized' });
  const backend = resolveColabBackend(req);
  if (!backend) return res.status(503).json({ error: '请先点击顶部状态灯启动 Colab L4 GPU 节点，后端在线后即可将权重下载到 Google Drive。' });
  try {
    const r = await fetch(`${backend}/api/studio/models/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body || {}),
      signal: AbortSignal.timeout(15000),
    });
    return res.status(r.status).json(await r.json());
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

app.post('/api/v1/models/delete', async (req, res) => {
  if (!isAuthorizedExternalCall(req)) return res.status(401).json({ error: 'Unauthorized' });
  const backend = resolveColabBackend(req);
  if (!backend) return res.status(503).json({ error: 'Colab GPU 节点未在线' });
  try {
    const r = await fetch(`${backend}/api/studio/models/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body || {}),
      signal: AbortSignal.timeout(15000),
    });
    return res.status(r.status).json(await r.json());
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

app.post('/api/v1/models/load', async (req, res) => {
  if (!isAuthorizedExternalCall(req)) {
    return res.status(401).json({ error: '缺少有效的 Authorization: Bearer <API_KEY>' });
  }
  const backend = resolveColabBackend(req);
  if (!backend) {
    return res.status(503).json({ error: '当前没有在线的 Colab GPU 推理节点，请先启动 Colab 后端节点并完成 Google 账号自动配对。' });
  }
  const hfRepo = String(req.body?.model || req.body?.hfRepo || 'unsloth/Qwen2.5-VL-7B-Instruct-GGUF:Q4_K_M').trim();
  try {
    const r = await fetch(`${backend}/api/studio/llama/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hfRepo,
        ctxSize: Number(req.body?.ctxSize || 8192),
        kvQuant: String(req.body?.kvQuant || 'q8_0'),
        flashAttn: req.body?.flashAttn !== false,
        hfToken: String(req.body?.hfToken || ''),
      }),
      signal: AbortSignal.timeout(15000),
    });
    const d = await r.json();
    return res.status(r.status).json({ ...d, model: hfRepo });
  } catch (err) {
    return res.status(502).json({ error: `Colab GPU 节点通信失败：${err.message}` });
  }
});

app.post('/api/v1/models/unload', async (req, res) => {
  if (!isAuthorizedExternalCall(req)) return res.status(401).json({ error: 'Unauthorized' });
  const backend = resolveColabBackend(req);
  if (!backend) return res.status(503).json({ error: 'Colab GPU 节点未在线' });
  try {
    const r = await fetch(`${backend}/api/studio/stop`, { method: 'POST', signal: AbortSignal.timeout(10000) });
    return res.status(r.status).json(await r.json());
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

async function callColabAnalyze(backend, { prompt, imageBase64, imageUrl, systemPrompt, temperature, maxTokens }) {
  const sys =
    systemPrompt ||
    '你是一位专业的多模态视觉与提示词分析专家。请先用清晰中文回答用户问题；如需联动生图，请在末尾用 [IMAGE_PROMPT] ... [/IMAGE_PROMPT] 输出高质量英文生图提示词。';
  const content = [{ type: 'text', text: prompt || '请详细分析这张图片的内容。' }];
  const img = imageBase64 || imageUrl || '';
  if (img) content.push({ type: 'image_url', image_url: { url: img } });

  const r = await fetch(`${backend}/api/studio/llama/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'colab-gguf',
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content },
      ],
      temperature: Number(temperature ?? 0.6),
      max_tokens: Number(maxTokens || 1024),
    }),
    signal: AbortSignal.timeout(180000),
  });
  const d = await r.json();
  if (!r.ok) {
    const errMsg = d?.error?.message || d?.error || 'Colab llama.cpp 推理失败';
    const err = new Error(errMsg);
    err.status = r.status;
    throw err;
  }
  const analysis = d?.choices?.[0]?.message?.content || '';
  const m = analysis.match(/\[IMAGE_PROMPT\]([\s\S]*?)\[\/IMAGE_PROMPT\]/i);
  return {
    ok: true,
    engine: 'colab-llama.cpp',
    model: d?.model || 'colab-gguf',
    analysis,
    extractedPrompt: m ? m[1].trim() : '',
    usage: d?.usage || null,
  };
}

async function callColabGenerate(backend, { prompt, model, mediaType, width, height, steps, numFrames, fps }) {
  const r = await fetch(`${backend}/api/studio/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt,
      model: model || 'Lightricks/LTX-Video',
      mediaType: mediaType || 'auto',
      width: Number(width || 704),
      height: Number(height || 480),
      steps: Number(steps || 20),
      numFrames: Number(numFrames || 33),
      fps: Number(fps || 16),
    }),
    signal: AbortSignal.timeout(300000),
  });
  const d = await r.json();
  if (!r.ok) {
    const err = new Error(d?.error || 'Colab GPU 生成失败');
    err.status = r.status;
    throw err;
  }
  return { ...d, engine: 'colab-diffusers' };
}

app.post('/api/v1/analyze', async (req, res) => {
  if (!isAuthorizedExternalCall(req)) {
    return res.status(401).json({ error: '缺少有效的 Authorization: Bearer <API_KEY>' });
  }
  const backend = resolveColabBackend(req);
  if (!backend) {
    return res.status(503).json({ error: 'Colab GPU 推理节点未在线，请确认后端节点已启动并与你的 Google 账号自动配对。' });
  }
  try {
    const result = await callColabAnalyze(backend, {
      prompt: req.body?.prompt,
      imageBase64: req.body?.imageBase64 || req.body?.imageDataUrl,
      imageUrl: req.body?.imageUrl,
      systemPrompt: req.body?.systemPrompt,
      temperature: req.body?.temperature,
      maxTokens: req.body?.maxTokens,
    });
    return res.json(result);
  } catch (err) {
    return res.status(err.status || 502).json({ error: err.message });
  }
});

app.post('/api/v1/generate', async (req, res) => {
  if (!isAuthorizedExternalCall(req)) {
    return res.status(401).json({ error: '缺少有效的 Authorization: Bearer <API_KEY>' });
  }
  const backend = resolveColabBackend(req);
  if (!backend) {
    return res.status(503).json({ error: 'Colab GPU 推理节点未在线，请确认后端节点已启动。' });
  }
  try {
    const result = await callColabGenerate(backend, {
      prompt: req.body?.prompt,
      model: req.body?.model,
      mediaType: req.body?.mediaType,
      width: req.body?.width,
      height: req.body?.height,
      steps: req.body?.steps,
      numFrames: req.body?.numFrames,
      fps: req.body?.fps,
    });
    return res.json(result);
  } catch (err) {
    return res.status(err.status || 502).json({ error: err.message });
  }
});

app.post('/api/v1/pipeline/run', async (req, res) => {
  if (!isAuthorizedExternalCall(req)) {
    return res.status(401).json({ error: '缺少有效的 Authorization: Bearer <API_KEY>' });
  }
  const backend = resolveColabBackend(req);
  if (!backend) {
    return res.status(503).json({ error: 'Colab GPU 推理节点未在线，请确认后端节点已启动。' });
  }
  try {
    const runAnalyze = req.body?.runAnalyze !== false;
    const runGenerate = req.body?.runGenerate !== false;
    let analysis = '';
    let extractedPrompt = '';
    if (runAnalyze) {
      const a = await callColabAnalyze(backend, {
        prompt: req.body?.prompt,
        imageBase64: req.body?.imageBase64 || req.body?.imageDataUrl,
        imageUrl: req.body?.imageUrl,
      });
      analysis = a.analysis;
      extractedPrompt = a.extractedPrompt;
    }
    let mediaType = '';
    let imageDataUrl = '';
    let videoDataUrl = '';
    if (runGenerate) {
      const genPrompt = extractedPrompt || req.body?.generatePrompt || req.body?.prompt;
      const g = await callColabGenerate(backend, {
        prompt: genPrompt,
        model: req.body?.generateModel || 'Lightricks/LTX-Video',
        mediaType: req.body?.mediaType || 'auto',
        width: req.body?.width || 704,
        height: req.body?.height || 480,
        steps: req.body?.steps || 20,
        numFrames: req.body?.numFrames || 33,
        fps: req.body?.fps || 16,
      });
      mediaType = g.mediaType || 'image';
      imageDataUrl = g.imageDataUrl || '';
      videoDataUrl = g.videoDataUrl || '';
    }
    return res.json({ ok: true, analysis, extractedPrompt, mediaType, imageDataUrl, videoDataUrl });
  } catch (err) {
    return res.status(err.status || 502).json({ error: err.message });
  }
});

// OpenAI-Compatible Endpoint (/v1/models & /v1/chat/completions)
app.get('/v1/models', (_req, res) => {
  res.json({
    object: 'list',
    data: [
      { id: 'colab-gguf', object: 'model', owned_by: 'colab-gpu' },
      { id: 'unsloth/Qwen2.5-VL-7B-Instruct-GGUF:Q4_K_M', object: 'model', owned_by: 'colab-gpu' },
    ],
  });
});

app.post('/v1/chat/completions', async (req, res) => {
  if (!isAuthorizedExternalCall(req)) {
    return res.status(401).json({ error: { message: 'Invalid API Key', type: 'invalid_request_error' } });
  }
  const backend = resolveColabBackend(req);
  if (!backend) {
    return res.status(503).json({ error: { message: 'No active Colab GPU worker connected', type: 'service_unavailable' } });
  }
  try {
    const r = await fetch(`${backend}/api/studio/llama/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body || {}),
      signal: AbortSignal.timeout(180000),
    });
    const text = await r.text();
    res.status(r.status);
    res.setHeader('Content-Type', r.headers.get('content-type') || 'application/json');
    return res.send(text);
  } catch (err) {
    return res.status(502).json({ error: { message: err.message, type: 'upstream_error' } });
  }
});

// ========================
// Direct Google Drive REST API (OAuth drive.file)
// ========================
async function ensureDriveFolder(accessToken, folderName = 'AI_Cloud_Studio') {
  const q = encodeURIComponent(
    `name='${folderName}' and mimeType='application/vnd.google-apps.folder' and trashed=false`
  );
  const searchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&spaces=drive`,
    { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15000) }
  );
  if (!searchRes.ok) throw new Error(`Google Drive 查询失败 (${searchRes.status})`);
  const searchData = await searchRes.json();
  if (searchData.files?.length) return searchData.files[0].id;

  const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: folderName, mimeType: 'application/vnd.google-apps.folder' }),
    signal: AbortSignal.timeout(15000),
  });
  if (!createRes.ok) throw new Error(`创建 Google Drive 目录失败 (${createRes.status})`);
  return (await createRes.json()).id;
}

app.get('/api/drive/files', async (req, res) => {
  const accessToken = String(req.headers['x-google-access-token'] || '').trim();
  if (!accessToken) {
    return res.status(401).json({ error: '请先点击右上角「👤 Google 登录 & 云盘」授权访问你的 Google Drive。' });
  }
  try {
    const folderId = await ensureDriveFolder(accessToken);
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
    const r = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=createdTime desc&pageSize=40&fields=files(id,name,mimeType,size,createdTime,webViewLink,thumbnailLink)`,
      { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15000) }
    );
    if (!r.ok) return res.status(r.status).json({ error: await r.text() });
    const data = await r.json();
    return res.json({ ok: true, folderId, folderName: 'AI_Cloud_Studio', files: data.files || [] });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

app.post('/api/drive/save', async (req, res) => {
  const accessToken = String(req.headers['x-google-access-token'] || '').trim();
  if (!accessToken) return res.status(401).json({ error: '请先授权 Google 登录以保存到云盘。' });

  const filename = String(req.body?.filename || `studio_${Date.now()}.txt`).trim();
  const mimeType = String(req.body?.mimeType || 'text/plain; charset=utf-8').trim();
  const contentBase64 = String(req.body?.contentBase64 || '').trim();
  const textContent = String(req.body?.textContent || '');

  try {
    const folderId = await ensureDriveFolder(accessToken);
    const fileBytes = contentBase64 ? Buffer.from(contentBase64, 'base64') : Buffer.from(textContent, 'utf8');
    const boundary = `ai_cloud_studio_${Date.now()}`;
    const metadata = JSON.stringify({ name: filename, parents: [folderId] });
    const head = Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
      'utf8'
    );
    const tail = Buffer.from(`\r\n--${boundary}--`, 'utf8');
    const uploadRes = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink,mimeType,size',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body: Buffer.concat([head, fileBytes, tail]),
        signal: AbortSignal.timeout(60000),
      }
    );
    if (!uploadRes.ok) return res.status(uploadRes.status).json({ error: await uploadRes.text() });
    return res.json({ ok: true, file: await uploadRes.json() });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

app.get(['/', '*'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(STUDIO_WEB_DIR, 'index.html'));
});

const port = Number(process.env.PORT) || 8080;
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
app.listen(port, host, () => {
  console.log(`AI Cloud Studio (Colab Inference Gateway) listening on http://localhost:${port}`);
});
