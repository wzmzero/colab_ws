import compression from 'compression';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const FRONTEND_DIR = path.join(__dirname, 'comfyui_frontend');
const FIREBASE_CONFIG = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'firebase-applet-config.json'), 'utf8')
);
const REGISTRY_FILE = '/tmp/colab_registry.json';
const colabRegistry = new Map();
try {
  if (fs.existsSync(REGISTRY_FILE)) {
    const saved = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
    for (const [k, v] of Object.entries(saved)) colabRegistry.set(k, v);
  }
} catch {
  // ignore corrupted temp registry
}

function saveColabRegistry() {
  try {
    fs.writeFileSync(REGISTRY_FILE, JSON.stringify(Object.fromEntries(colabRegistry)), 'utf8');
  } catch {
    // ignore
  }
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
    return {
      uid: u.localId,
      email: String(u.email).toLowerCase(),
      displayName: u.displayName || u.email,
      photoUrl: u.photoUrl || '',
    };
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
    return {
      email: String(data.email).toLowerCase(),
      name: data.name || data.email,
      picture: data.picture || '',
    };
  } catch {
    return null;
  }
}

const app = express();
app.use(compression());
app.use(express.json({ limit: '16mb', strict: false }));
app.use(express.text({ type: 'text/*', limit: '16mb' }));

const memorySettings = {
  'Comfy.InstalledVersion': '1.62.3',
  'Comfy.TutorialCompleted': true,
  'Comfy.OnboardingCoachmarks.Seen': ['appMode', 'firstRun'],
  'Comfy.Notification.ShowVersionUpdates': false,
  'Comfy.UseNewMenu': 'Top',
};
const memoryUserdata = new Map();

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

function getBackendUrl(req) {
  const fromHeader = req.headers['x-colab-backend'];
  const fromCookie = parseCookies(req.headers.cookie).colab_backend_url;
  const raw = String(fromHeader || fromCookie || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?$/.test(raw)) {
    return raw;
  }
  return '';
}

const OFFLINE_OBJECT_INFO = {
  UNETLoader: {
    input: {
      required: {
        unet_name: [
          [
            'minimax_h3_int8_convrot.safetensors',
            'minimax_h3_fp8_scaled.safetensors',
            'wan2.2_t2v_14B_fp8.safetensors',
          ],
        ],
        weight_dtype: [['default', 'fp8_e4m3fn', 'fp8_e5m2']],
      },
    },
    output: ['MODEL'],
    output_is_list: [false],
    output_name: ['MODEL'],
    name: 'UNETLoader',
    display_name: 'Load Diffusion Model',
    category: 'advanced/loaders',
  },
  UnetLoaderGGUF: {
    input: {
      required: {
        unet_name: [['minimax_h3_q4_k_m.gguf', 'wan2.2_q4_k_m.gguf']],
      },
    },
    output: ['MODEL'],
    output_is_list: [false],
    output_name: ['MODEL'],
    name: 'UnetLoaderGGUF',
    display_name: 'Unet Loader (GGUF)',
    category: 'bootleg',
  },
  CLIPLoader: {
    input: {
      required: {
        clip_name: [['qwen3_vl_nvfp4.safetensors', 'umt5_xxl_fp8_e4m3fn_scaled.safetensors']],
        type: [['minimax_h3', 'wan', 'ltxv', 'flux']],
      },
    },
    output: ['CLIP'],
    output_is_list: [false],
    output_name: ['CLIP'],
    name: 'CLIPLoader',
    display_name: 'Load CLIP',
    category: 'advanced/loaders',
  },
  CheckpointLoaderSimple: {
    input: {
      required: {
        ckpt_name: [['ltx-2.5-fp8.safetensors', 'flux_dev_fp8.safetensors']],
      },
    },
    output: ['MODEL', 'CLIP', 'VAE'],
    output_is_list: [false, false, false],
    output_name: ['MODEL', 'CLIP', 'VAE'],
    name: 'CheckpointLoaderSimple',
    display_name: 'Load Checkpoint',
    category: 'loaders',
  },
  VAELoader: {
    input: {
      required: {
        vae_name: [['minimax_h3_vae_bundle.safetensors', 'wan_2.1_vae.safetensors']],
      },
    },
    output: ['VAE'],
    output_is_list: [false],
    output_name: ['VAE'],
    name: 'VAELoader',
    display_name: 'Load VAE',
    category: 'loaders',
  },
  LoraLoader: {
    input: {
      required: {
        model: ['MODEL'],
        clip: ['CLIP'],
        lora_name: [['h3_turbo_lora.safetensors']],
        strength_model: ['FLOAT', { default: 1.0, min: -2.0, max: 2.0, step: 0.05 }],
        strength_clip: ['FLOAT', { default: 1.0, min: -2.0, max: 2.0, step: 0.05 }],
      },
    },
    output: ['MODEL', 'CLIP'],
    output_is_list: [false, false],
    output_name: ['MODEL', 'CLIP'],
    name: 'LoraLoader',
    display_name: 'Load LoRA',
    category: 'loaders',
  },
  CLIPTextEncode: {
    input: {
      required: {
        text: ['STRING', { multiline: true, default: '' }],
        clip: ['CLIP'],
      },
    },
    output: ['CONDITIONING'],
    output_is_list: [false],
    output_name: ['CONDITIONING'],
    name: 'CLIPTextEncode',
    display_name: 'CLIP Text Encode (Prompt)',
    category: 'conditioning',
  },
  EmptyLatentImage: {
    input: {
      required: {
        width: ['INT', { default: 1024, min: 64, max: 4096, step: 8 }],
        height: ['INT', { default: 1024, min: 64, max: 4096, step: 8 }],
        batch_size: ['INT', { default: 1, min: 1, max: 16 }],
      },
    },
    output: ['LATENT'],
    output_is_list: [false],
    output_name: ['LATENT'],
    name: 'EmptyLatentImage',
    display_name: 'Empty Latent Image',
    category: 'latent',
  },
  KSampler: {
    input: {
      required: {
        model: ['MODEL'],
        seed: ['INT', { default: 0, min: 0, max: 2147483647 }],
        steps: ['INT', { default: 20, min: 1, max: 100 }],
        cfg: ['FLOAT', { default: 7.0, min: 0.0, max: 30.0, step: 0.5 }],
        sampler_name: [['euler', 'uni_pc', 'dpmpp_2m']],
        scheduler: [['normal', 'simple', 'karras']],
        positive: ['CONDITIONING'],
        negative: ['CONDITIONING'],
        latent_image: ['LATENT'],
        denoise: ['FLOAT', { default: 1.0, min: 0.0, max: 1.0, step: 0.01 }],
      },
    },
    output: ['LATENT'],
    output_is_list: [false],
    output_name: ['LATENT'],
    name: 'KSampler',
    display_name: 'KSampler',
    category: 'sampling',
  },
  VAEEncode: {
    input: { required: { pixels: ['IMAGE'], vae: ['VAE'] } },
    output: ['LATENT'],
    output_is_list: [false],
    output_name: ['LATENT'],
    name: 'VAEEncode',
    display_name: 'VAE Encode',
    category: 'latent',
  },
  VAEDecode: {
    input: { required: { samples: ['LATENT'], vae: ['VAE'] } },
    output: ['IMAGE'],
    output_is_list: [false],
    output_name: ['IMAGE'],
    name: 'VAEDecode',
    display_name: 'VAE Decode',
    category: 'latent',
  },
  LoadImage: {
    input: { required: { image: [['example.png']] } },
    output: ['IMAGE', 'MASK'],
    output_is_list: [false, false],
    output_name: ['IMAGE', 'MASK'],
    name: 'LoadImage',
    display_name: 'Load Image',
    category: 'image',
  },
  SaveImage: {
    input: {
      required: {
        images: ['IMAGE'],
        filename_prefix: ['STRING', { default: 'ComfyUI' }],
      },
    },
    output: [],
    output_is_list: [],
    output_name: [],
    output_node: true,
    name: 'SaveImage',
    display_name: 'Save Image',
    category: 'image',
  },
  GoogleDriveImageSaver: {
    input: {
      required: {
        images: ['IMAGE'],
        filename_prefix: ['STRING', { default: 'cloud_img' }],
        drive_output_dir: ['STRING', { default: '/content/drive/MyDrive/H3_Studio/outputs' }],
      },
    },
    output: ['STRING'],
    output_is_list: [false],
    output_name: ['saved_drive_path'],
    output_node: true,
    name: 'GoogleDriveImageSaver',
    display_name: 'Save Image (Google Drive)',
    category: 'ComfyUICloud/GoogleDrive',
    python_module: 'custom_nodes.comfyui_colab_adapter',
  },
};

for (const node of Object.values(OFFLINE_OBJECT_INFO)) {
  if (!node.python_module) {
    node.python_module = node.name === 'UnetLoaderGGUF' ? 'custom_nodes.ComfyUI-GGUF' : 'nodes';
  }
  if (typeof node.description !== 'string') node.description = '';
  if (typeof node.output_node !== 'boolean') node.output_node = false;
  if (!node.input_order && node.input?.required) {
    node.input_order = { required: Object.keys(node.input.required) };
  }
}

// Required CSS endpoint referenced by official ComfyUI index.html
app.get(['/user.css', '/api/user.css'], (_req, res) => {
  res.setHeader('Content-Type', 'text/css; charset=utf-8');
  res.send('/* ComfyUI Cloud user.css */\n');
});

// Cloud gateway control endpoints
app.get('/api/cloud/firebase-config', (_req, res) => {
  res.json({
    apiKey: FIREBASE_CONFIG.apiKey,
    authDomain: FIREBASE_CONFIG.authDomain,
    projectId: FIREBASE_CONFIG.projectId,
    storageBucket: FIREBASE_CONFIG.storageBucket,
    messagingSenderId: FIREBASE_CONFIG.messagingSenderId,
    appId: FIREBASE_CONFIG.appId,
  });
});

app.post('/api/cloud/colab/register', async (req, res) => {
  const authHeader = String(req.headers.authorization || '');
  const accessToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const user = await verifyGoogleAccessToken(accessToken);
  if (!user) {
    return res.status(401).json({ error: 'Google OAuth 验证失败，请先在 Colab 完成 google.colab.auth.authenticate_user()' });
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
  colabRegistry.set(user.email, record);
  saveColabRegistry();
  return res.json({ ok: true, email: user.email, worker: record });
});

app.get('/api/cloud/colab/discover', async (req, res) => {
  const authHeader = String(req.headers.authorization || '');
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const user = await verifyFirebaseIdToken(idToken);
  if (!user) {
    return res.status(401).json({ error: '请先使用 Google 账号登录' });
  }
  const record = colabRegistry.get(user.email) || null;
  const isFresh = record && Date.now() - record.updatedAt < 5 * 60 * 1000;
  const worker = isFresh ? record : null;
  const currentBackendUrl = getBackendUrl(req);
  let autoConnected = false;

  if (worker && req.query.autoconnect === '1' && currentBackendUrl !== worker.backendUrl) {
    res.setHeader(
      'Set-Cookie',
      `colab_backend_url=${encodeURIComponent(worker.backendUrl)}; Path=/; Max-Age=604800; SameSite=Lax`
    );
    autoConnected = true;
  }

  return res.json({
    ok: true,
    email: user.email,
    displayName: user.displayName,
    worker,
    currentBackendUrl: autoConnected ? worker.backendUrl : currentBackendUrl,
    autoConnected,
  });
});

app.get('/api/cloud/backend', (req, res) => {
  res.json({ backendUrl: getBackendUrl(req) });
});

app.post('/api/cloud/backend', (req, res) => {
  const raw = String(req.body?.backendUrl || '').trim().replace(/\/+$/, '');
  if (raw && !/^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?$/.test(raw)) {
    return res.status(400).json({ error: '请输入有效的 https://... 隧道地址' });
  }
  res.setHeader(
    'Set-Cookie',
    `colab_backend_url=${encodeURIComponent(raw)}; Path=/; Max-Age=604800; SameSite=Lax`
  );
  return res.json({ ok: true, backendUrl: raw });
});

async function proxyToColab(req, res, targetPath) {
  const backend = getBackendUrl(req);
  if (!backend) return false;

  const url = `${backend}${targetPath}`;
  try {
    const init = {
      method: req.method,
      headers: { Accept: req.headers.accept || '*/*' },
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (req.headers['content-type']?.includes('application/json')) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(req.body || {});
      } else if (typeof req.body === 'string') {
        init.headers['Content-Type'] = req.headers['content-type'] || 'text/plain';
        init.body = req.body;
      }
    }
    const upstream = await fetch(url, init);
    res.status(upstream.status);
    const ct = upstream.headers.get('content-type');
    if (ct) res.setHeader('Content-Type', ct);
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.send(buf);
    return true;
  } catch (err) {
    res.status(502).json({ error: `无法连接 Colab 后端 (${backend})：${err.message}` });
    return true;
  }
}

// Always inject our non-invasive ComfyUI Cloud Gateway extension into /extensions
app.get(['/extensions', '/api/extensions'], async (req, res) => {
  const baseExts = ['/extensions/comfyui_cloud/cloud_gateway.js?v=3'];
  const backend = getBackendUrl(req);
  if (backend) {
    try {
      const r = await fetch(`${backend}/extensions`, { signal: AbortSignal.timeout(4000) });
      if (r.ok) {
        const list = await r.json();
        if (Array.isArray(list)) {
          return res.json(Array.from(new Set([...list, ...baseExts])));
        }
      }
    } catch {
      // fall back
    }
  }
  return res.json(baseExts);
});

// Unified ComfyUI API handler (proxies to Colab when connected, clean spec-compliant fallback offline)
async function handleComfyApi(req, res) {
  const rawUrl = req.originalUrl;
  const proxiedPath = rawUrl.startsWith('/api/') ? rawUrl.slice(4) : rawUrl;
  const pathname = proxiedPath.split('?')[0];

  if (getBackendUrl(req)) {
    const handled = await proxyToColab(req, res, proxiedPath);
    if (handled) return;
  }

  if (pathname === '/object_info' || pathname.startsWith('/object_info/')) {
    return res.json(OFFLINE_OBJECT_INFO);
  }
  if (pathname === '/users') {
    return res.json({ storage: 'server', migrated: true });
  }
  if (pathname === '/system_stats') {
    return res.json({
      system: {
        os: 'posix',
        ram_total: 16 * 1024 ** 3,
        ram_free: 12 * 1024 ** 3,
        comfyui_version: '0.3.26',
        required_frontend_version: '1.62.3',
        python_version: '3.12.0',
        pytorch_version: '2.6.0',
        embedded_python: false,
        argv: [],
      },
      devices: [
        {
          name: 'Colab GPU (点击右上角连接)',
          type: 'cpu',
          index: 0,
          vram_total: 0,
          vram_free: 0,
          torch_vram_total: 0,
          torch_vram_free: 0,
        },
      ],
    });
  }
  if (pathname === '/prompt') {
    if (req.method === 'POST') {
      return res.status(400).json({
        error: {
          type: 'colab_not_connected',
          message: '请先点击右上角「☁️ ComfyUI Cloud -> ⚡ 连接 Colab GPU」绑定你的 Colab 后端地址后再运行。',
        },
        node_errors: {},
      });
    }
    return res.json({ exec_info: { queue_remaining: 0 } });
  }
  if (pathname === '/queue') {
    return res.json({ queue_running: [], queue_pending: [] });
  }
  if (pathname === '/history' || pathname.startsWith('/history/')) {
    return res.json({});
  }
  if (pathname === '/settings') {
    if (req.method === 'POST' && req.body && typeof req.body === 'object') {
      Object.assign(memorySettings, req.body);
    }
    return res.json(memorySettings);
  }
  if (pathname.startsWith('/settings/')) {
    const key = decodeURIComponent(pathname.slice('/settings/'.length));
    if (req.method === 'POST') {
      let val = req.body;
      if (typeof val === 'string') {
        try {
          val = JSON.parse(val);
        } catch {
          // keep raw string
        }
      }
      memorySettings[key] = val;
      return res.status(200).json(memorySettings[key]);
    }
    return res.json(memorySettings[key] ?? null);
  }
  if (pathname === '/userdata' || pathname === '/v2/userdata') {
    return res.json([]);
  }
  if (pathname.startsWith('/userdata/')) {
    const fileKey = decodeURIComponent(pathname.slice('/userdata/'.length));
    if (fileKey === 'user.css' && req.method === 'GET' && !memoryUserdata.has(fileKey)) {
      res.setHeader('Content-Type', 'text/css; charset=utf-8');
      return res.send('/* ComfyUI Cloud user.css */\n');
    }
    if (req.method === 'POST') {
      memoryUserdata.set(fileKey, typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
      return res.status(200).json({ ok: true });
    }
    if (req.method === 'DELETE') {
      memoryUserdata.delete(fileKey);
      return res.status(204).end();
    }
    if (!memoryUserdata.has(fileKey)) {
      return res.status(404).json({ error: 'Not found' });
    }
    res.setHeader('Content-Type', 'application/json');
    return res.send(memoryUserdata.get(fileKey));
  }
  if (pathname === '/default_workflow') {
    return res.status(404).json({ error: 'No custom default workflow' });
  }
  if (pathname.startsWith('/internal/files/')) {
    return res.json([]);
  }
  if (pathname.startsWith('/internal/logs')) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.send('');
  }
  if (pathname === '/features') {
    return res.json({
      supports_preview_metadata: true,
      max_upload_size: 104857600,
    });
  }
  if (pathname === '/embeddings' || pathname === '/models' || pathname.startsWith('/models/') || pathname.startsWith('/experiment/models')) {
    return res.json([]);
  }
  if (pathname === '/workflow_templates' || pathname === '/global_subgraphs' || pathname === '/i18n' || pathname === '/node_replacements' || pathname === '/folder_paths') {
    return res.json({});
  }
  if (pathname === '/jobs') {
    return res.json({ jobs: [], pagination: { total: 0, limit: 20, offset: 0, has_more: false } });
  }
  if (pathname === '/assets') {
    return res.json({ assets: [], total: 0 });
  }
  if (pathname === '/cloud_studio/resources') {
    return res.json({
      gpu: { available: false, name: '未连接 Colab GPU', vramUsedGb: 0, vramTotalGb: 0, vramPercent: 0, utilPercent: 0, tempC: 0 },
      ram: { usedGb: 0, totalGb: 0, percent: 0 },
      localDisk: { path: '/', usedGb: 0, freeGb: 0, totalGb: 0, percent: 0 },
      driveMounted: false,
      driveDisk: null,
      ggufSupport: false,
    });
  }
  if (pathname === '/cloud_studio/models/scan') return res.json({ models: [] });
  if (pathname === '/cloud_studio/downloads') return res.json({ tasks: [] });
  if (pathname === '/cloud_studio/drive/files') return res.json({ files: [], driveMounted: false });

  return res.json({});
}

// Unified AI Cloud Studio backend API (/api/studio/*) -> proxies to Colab studio_worker.py when connected
app.all('/api/studio/*', async (req, res) => {
  const backend = getBackendUrl(req);
  if (backend) {
    if (req.path === '/api/studio/status') {
      try {
        const upstream = await fetch(`${backend}${req.originalUrl}`, { signal: AbortSignal.timeout(6000) });
        const data = await upstream.json();
        return res.status(upstream.status).json({ ...data, connected: true, backendUrl: backend });
      } catch (err) {
        return res.json({
          connected: false,
          engine: 'idle',
          statusMessage: `后端连接中断 (${err.message})`,
          gpu: { available: false, name: '连接中断', vramUsedGb: 0, vramTotalGb: 0, vramPercent: 0, utilPercent: 0, tempC: 0 },
        });
      }
    }
    const handled = await proxyToColab(req, res, req.originalUrl);
    if (handled) return;
  }

  if (req.path === '/api/studio/status') {
    return res.json({
      connected: false,
      engine: 'idle',
      activeModel: '',
      statusMessage: '尚未连接 GPU 后端 — 点击右上角「⚡ 连接算力后端」一键接入。',
      gpu: { available: false, name: '未连接后端', vramUsedGb: 0, vramTotalGb: 0, vramPercent: 0, utilPercent: 0, tempC: 0 },
      ram: { usedGb: 0, totalGb: 0, percent: 0 },
      driveMounted: false,
      driveDisk: null,
    });
  }
  if (req.path === '/api/studio/drive/inventory') {
    return res.json({ driveMounted: false, driveRoot: '', models: [], outputs: [], downloads: [] });
  }
  return res.status(400).json({
    error: '请先点击右上角「⚡ 连接算力后端」启动并配对你的 Colab GPU 节点（挂载 Google Drive 后即可运行）。',
  });
});

// Route ALL /api/*, /internal/*, and standard root ComfyUI API paths cleanly (NEVER fall through to index.html!)
app.all('/api/*', handleComfyApi);
app.all('/internal/*', handleComfyApi);
app.all('/cloud_studio/*', handleComfyApi);
for (const rootApi of [
  '/object_info',
  '/object_info/*',
  '/prompt',
  '/queue',
  '/history',
  '/history/*',
  '/view',
  '/interrupt',
  '/free',
  '/system_stats',
  '/embeddings',
  '/models',
  '/models/*',
  '/features',
  '/settings',
  '/settings/*',
  '/userdata',
  '/userdata/*',
  '/users',
  '/workflow_templates',
  '/global_subgraphs',
  '/default_workflow',
  '/node_replacements',
  '/folder_paths',
]) {
  app.all(rootApi, handleComfyApi);
}

// Primary Website: AI Cloud Studio (Multimodal llama.cpp + ComfyUI + Google Drive)
const STUDIO_WEB_DIR = path.join(__dirname, 'studio_web');
app.get('/', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(STUDIO_WEB_DIR, 'index.html'));
});
app.get('/comfy/', (_req, res) => res.redirect(302, '/comfy'));
app.get('/comfy', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(FRONTEND_DIR, 'index.html'));
});

// Serve 100% official ComfyUI_frontend static bundle with strong caching (index: false so / serves Studio)
app.use(
  express.static(FRONTEND_DIR, {
    index: false,
    maxAge: '1d',
    setHeaders(res, filePath) {
      if (filePath.endsWith('index.html') || filePath.endsWith('cloud_gateway.js')) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  })
);

app.get('*', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(STUDIO_WEB_DIR, 'index.html'));
});

const server = http.createServer(app);

const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (clientWs, req) => {
  const backend = getBackendUrl(req);
  if (!backend) {
    clientWs.send(
      JSON.stringify({
        type: 'status',
        data: { status: { exec_info: { queue_remaining: 0 } }, sid: 'cloud-offline' },
      })
    );
    return;
  }

  const wsUrl = backend.replace(/^http/i, 'ws') + (req.url || '/ws');
  const upstreamWs = new WebSocket(wsUrl);

  upstreamWs.on('message', (data, isBinary) => {
    if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data, { binary: isBinary });
  });
  clientWs.on('message', (data, isBinary) => {
    if (upstreamWs.readyState === WebSocket.OPEN) upstreamWs.send(data, { binary: isBinary });
  });
  upstreamWs.on('close', () => clientWs.close());
  upstreamWs.on('error', () => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(
        JSON.stringify({
          type: 'status',
          data: { status: { exec_info: { queue_remaining: 0 } }, sid: 'cloud-offline' },
        })
      );
    }
  });
  clientWs.on('close', () => upstreamWs.close());
});

const port = Number(process.env.PORT) || 8080;
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
server.listen(port, host, () => {
  console.log(`Server listening on http://localhost:${port}`);
});
