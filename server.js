import compression from 'compression';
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

const app = express();
app.use(compression());
app.use(express.json({ limit: '25mb' }));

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

function getHfToken(req) {
  const fromHeader = String(req.headers['x-hf-token'] || '').trim();
  const fromCookie = String(parseCookies(req.headers.cookie).hf_api_token || '').trim();
  const fromEnv = String(process.env.HF_TOKEN || '').trim();
  return fromHeader || fromCookie || fromEnv;
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, mode: 'cloud-run-always-on', timestamp: Date.now() });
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

// Persist Hugging Face Token in an HttpOnly cookie so user configures it once in the website
app.get('/api/settings/hf-token', (req, res) => {
  const token = getHfToken(req);
  res.json({ configured: Boolean(token) });
});

app.post('/api/settings/hf-token', (req, res) => {
  const token = String(req.body?.token || '').trim();
  const secureFlag = process.env.K_SERVICE ? '; Secure' : '';
  if (!token) {
    res.setHeader('Set-Cookie', `hf_api_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secureFlag}`);
    return res.json({ ok: true, configured: false });
  }
  res.setHeader(
    'Set-Cookie',
    `hf_api_token=${encodeURIComponent(token)}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax${secureFlag}`
  );
  return res.json({ ok: true, configured: true });
});

// Node 2: Multimodal Image + Text Analysis via Hugging Face Inference Router
app.post('/api/pipeline/analyze', async (req, res) => {
  const hfToken = getHfToken(req);
  if (!hfToken) {
    return res.status(401).json({
      error: '请先点击右上角「🔑 配置 HF Token」保存你的 Hugging Face Token（hf_...），即可秒速运行多模态分析。',
    });
  }

  const model = String(req.body?.model || 'Qwen/Qwen2.5-VL-7B-Instruct').trim();
  const prompt = String(req.body?.prompt || '请详细分析这张图片的内容、主体、风格与光影。').trim();
  const systemPrompt = String(
    req.body?.systemPrompt ||
      '你是一位专业的多模态视觉与提示词分析专家。请先用清晰的中文回答用户问题；若用户需要生图/生视频提示词，请在末尾单独用 [IMAGE_PROMPT] ... [/IMAGE_PROMPT] 标出可直接用于 FLUX/SD 生成的高质量英文提示词。'
  ).trim();
  const imageDataUrl = String(req.body?.imageDataUrl || '').trim();
  const temperature = Number(req.body?.temperature ?? 0.6);

  const userContent = [{ type: 'text', text: prompt }];
  if (imageDataUrl.startsWith('data:image/')) {
    userContent.push({ type: 'image_url', image_url: { url: imageDataUrl } });
  }

  try {
    const upstream = await fetch('https://router.huggingface.co/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hfToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
        temperature,
        max_tokens: 1024,
      }),
      signal: AbortSignal.timeout(90000),
    });

    const text = await upstream.text();
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {
      return res.status(upstream.status || 502).json({ error: `Hugging Face 返回异常: ${text.slice(0, 300)}` });
    }

    if (!upstream.ok) {
      const msg = data?.error?.message || data?.error || JSON.stringify(data).slice(0, 300);
      return res.status(upstream.status).json({ error: `模型推理失败 (${model}): ${msg}` });
    }

    const analysis = data?.choices?.[0]?.message?.content || '';
    const match = analysis.match(/\[IMAGE_PROMPT\]([\s\S]*?)\[\/IMAGE_PROMPT\]/i);
    const extractedPrompt = match ? match[1].trim() : '';

    return res.json({
      ok: true,
      model,
      analysis,
      extractedPrompt,
      usage: data?.usage || null,
    });
  } catch (err) {
    return res.status(502).json({ error: `调用 Hugging Face 失败：${err.message}` });
  }
});

// Node 3: Image Generation via Hugging Face Inference Router (FLUX.1 / SD 3.5 / Custom)
app.post('/api/pipeline/generate', async (req, res) => {
  const hfToken = getHfToken(req);
  if (!hfToken) {
    return res.status(401).json({
      error: '请先点击右上角「🔑 配置 HF Token」保存你的 Hugging Face Token（hf_...）。',
    });
  }

  const model = String(req.body?.model || 'black-forest-labs/FLUX.1-schnell').trim();
  const prompt = String(req.body?.prompt || '').trim();
  const width = Math.min(1536, Math.max(256, Number(req.body?.width || 1024)));
  const height = Math.min(1536, Math.max(256, Number(req.body?.height || 1024)));
  const steps = Math.min(50, Math.max(1, Number(req.body?.steps || 4)));

  if (!prompt) {
    return res.status(400).json({ error: '缺少生成提示词（请先运行分析节点或在生图节点输入提示词）。' });
  }

  try {
    const upstream = await fetch(`https://router.huggingface.co/hf-inference/models/${encodeURIComponent(model).replace(/%2F/g, '/')}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hfToken}`,
        'Content-Type': 'application/json',
        Accept: 'image/png',
      },
      body: JSON.stringify({
        inputs: prompt,
        parameters: { width, height, num_inference_steps: steps },
      }),
      signal: AbortSignal.timeout(120000),
    });

    const ct = upstream.headers.get('content-type') || '';
    if (!upstream.ok || !ct.startsWith('image/')) {
      const errText = await upstream.text();
      return res.status(upstream.status || 502).json({
        error: `生图推理失败 (${model}): ${errText.slice(0, 300)}`,
      });
    }

    const buf = Buffer.from(await upstream.arrayBuffer());
    const mimeType = ct.split(';')[0] || 'image/png';
    return res.json({
      ok: true,
      model,
      mimeType,
      imageDataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
    });
  } catch (err) {
    return res.status(502).json({ error: `调用生图接口失败：${err.message}` });
  }
});

// Google Drive Helpers (Direct Google Drive REST API using user's Google OAuth token)
async function ensureDriveFolder(accessToken, folderName = 'AI_Cloud_Studio') {
  const q = encodeURIComponent(
    `name='${folderName}' and mimeType='application/vnd.google-apps.folder' and trashed=false`
  );
  const searchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&spaces=drive`,
    { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15000) }
  );
  if (!searchRes.ok) {
    const err = await searchRes.text();
    throw new Error(`Google Drive 查询失败 (${searchRes.status}): ${err.slice(0, 200)}`);
  }
  const searchData = await searchRes.json();
  if (searchData.files?.length) {
    return searchData.files[0].id;
  }

  const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!createRes.ok) {
    const err = await createRes.text();
    throw new Error(`创建 Google Drive 目录失败 (${createRes.status}): ${err.slice(0, 200)}`);
  }
  const created = await createRes.json();
  return created.id;
}

app.get('/api/drive/files', async (req, res) => {
  const accessToken = String(req.headers['x-google-access-token'] || '').trim();
  if (!accessToken) {
    return res.status(401).json({ error: '请先点击右上角「👤 Google 登录 & 挂载云盘」授权访问你的 Google Drive。' });
  }
  try {
    const folderId = await ensureDriveFolder(accessToken);
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
    const r = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=createdTime desc&pageSize=40&fields=files(id,name,mimeType,size,createdTime,webViewLink,thumbnailLink)`,
      { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15000) }
    );
    if (!r.ok) {
      return res.status(r.status).json({ error: await r.text() });
    }
    const data = await r.json();
    return res.json({ ok: true, folderId, folderName: 'AI_Cloud_Studio', files: data.files || [] });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

app.post('/api/drive/save', async (req, res) => {
  const accessToken = String(req.headers['x-google-access-token'] || '').trim();
  if (!accessToken) {
    return res.status(401).json({ error: '请先授权 Google 登录以自动保存到 Google Drive。' });
  }

  const filename = String(req.body?.filename || `studio_${Date.now()}.txt`).trim();
  const mimeType = String(req.body?.mimeType || 'text/plain; charset=utf-8').trim();
  const contentBase64 = String(req.body?.contentBase64 || '').trim();
  const textContent = String(req.body?.textContent || '');

  try {
    const folderId = await ensureDriveFolder(accessToken);
    const fileBytes = contentBase64
      ? Buffer.from(contentBase64, 'base64')
      : Buffer.from(textContent, 'utf8');

    const boundary = `ai_cloud_studio_${Date.now()}`;
    const metadata = JSON.stringify({ name: filename, parents: [folderId] });
    const head = Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
      'utf8'
    );
    const tail = Buffer.from(`\r\n--${boundary}--`, 'utf8');
    const body = Buffer.concat([head, fileBytes, tail]);

    const uploadRes = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink,mimeType,size',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body,
        signal: AbortSignal.timeout(60000),
      }
    );
    if (!uploadRes.ok) {
      return res.status(uploadRes.status).json({ error: await uploadRes.text() });
    }
    const file = await uploadRes.json();
    return res.json({ ok: true, file });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

// Serve unified visual workflow web app
app.get(['/', '*'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(STUDIO_WEB_DIR, 'index.html'));
});

const port = Number(process.env.PORT) || 8080;
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
serverListen();

function serverListen() {
  app.listen(port, host, () => {
    console.log(`AI Cloud Studio listening on http://localhost:${port}`);
  });
}
