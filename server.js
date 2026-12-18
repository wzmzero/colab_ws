import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import admin from 'firebase-admin';
import { getFirestore } from 'firebase-admin/firestore';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const firebaseConfig = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'firebase-applet-config.json'), 'utf8')
);

if (!admin.apps.length) {
  admin.initializeApp({
    projectId: firebaseConfig.projectId,
  });
}

const db = getFirestore(admin.app(), firebaseConfig.firestoreDatabaseId);
const app = express();
app.use(express.json({ limit: '6mb' }));

const MEDIA_DIR = '/tmp/h3_studio_media';
fs.mkdirSync(MEDIA_DIR, { recursive: true });

async function verifyFirebaseUser(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return res.status(401).json({ error: 'Missing Authorization Bearer ID token' });
  }
  try {
    const decoded = await admin.auth().verifyIdToken(match[1]);
    req.user = decoded;
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired Firebase ID token' });
  }
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'minimax-h3-cloud-studio', comfyBridge: true, mediaPreview: true });
});

function serveNotebook(_req, res) {
  const nbPath = path.join(__dirname, 'MiniMax_H3_Cloud_Worker.ipynb');
  if (!fs.existsSync(nbPath)) {
    return res.status(404).json({ error: 'Colab notebook not found' });
  }
  res.setHeader('Content-Type', 'application/x-ipynb+json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="MiniMax_H3_Cloud_Worker.ipynb"');
  return res.sendFile(nbPath);
}

app.get('/api/notebook/minimax-h3-colab.ipynb', serveNotebook);
app.get('/api/notebook/cloud-comfyui-colab.ipynb', serveNotebook);

app.get('/api/adapter/comfyui_colab_adapter.py', (_req, res) => {
  const p = path.join(__dirname, 'comfyui_colab_adapter', '__init__.py');
  if (!fs.existsSync(p)) return res.status(404).send('Adapter not found');
  res.setHeader('Content-Type', 'text/x-python; charset=utf-8');
  return res.sendFile(p);
});

// Upload rendered preview media (MP4 / WebM / PNG / JPG) from Colab ComfyUI worker
app.post(
  '/api/worker/jobs/:jobId/media',
  verifyFirebaseUser,
  express.raw({ type: '*/*', limit: '30mb' }),
  async (req, res) => {
    try {
      const uid = req.user.uid;
      const { jobId } = req.params;
      const safeJobId = jobId.replace(/[^a-zA-Z0-9_-]/g, '');
      const ref = db.collection('jobs').doc(safeJobId);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ error: 'Job not found' });
      if (snap.data()?.ownerId !== uid) return res.status(403).json({ error: 'Forbidden' });

      const rawName = String(req.headers['x-filename'] || 'output.mp4');
      const safeName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_') || 'output.mp4';
      const jobDir = path.join(MEDIA_DIR, safeJobId);
      fs.mkdirSync(jobDir, { recursive: true });
      const filePath = path.join(jobDir, safeName);
      fs.writeFileSync(filePath, req.body);

      const isImage = /\.(png|jpg|jpeg|webp|gif)$/i.test(safeName);
      const previewUrl = `/api/media/${safeJobId}/${encodeURIComponent(safeName)}`;
      await ref.update({
        previewMediaUrl: previewUrl,
        previewMediaType: isImage ? 'image' : 'video',
        updatedAt: new Date().toISOString(),
      });
      return res.json({ ok: true, previewMediaUrl: previewUrl });
    } catch (err) {
      console.error('Media upload error:', err);
      return res.status(500).json({ error: 'Failed to store preview media' });
    }
  }
);

// Stream preview media with Range support for HTML5 <video>
app.get('/api/media/:jobId/:filename', (req, res) => {
  const safeJobId = req.params.jobId.replace(/[^a-zA-Z0-9_-]/g, '');
  const safeName = path.basename(req.params.filename).replace(/[^a-zA-Z0-9._-]/g, '_');
  const filePath = path.join(MEDIA_DIR, safeJobId, safeName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Media preview not found (expired or not uploaded)' });
  }
  return res.sendFile(filePath);
});

app.post('/api/worker/heartbeat', verifyFirebaseUser, async (req, res) => {
  try {
    const uid = req.user.uid;
    const {
      workerId,
      name = 'Colab ComfyUI Worker',
      gpuType = 'L4',
      vramGb = 24,
      driveMounted = true,
      drivePath = '/content/drive/MyDrive/H3_Studio',
      comfyConnected = true,
      comfyPublicUrl = '',
      installedModelsJson = '[]',
      status = 'online',
    } = req.body || {};

    const now = new Date().toISOString();
    const safeId =
      typeof workerId === 'string' && /^[a-zA-Z0-9_-]{3,64}$/.test(workerId)
        ? `${uid.slice(0, 8)}_${workerId}`
        : `${uid.slice(0, 8)}_colab_comfy`;

    const ref = db.collection('workers').doc(safeId);
    const existing = await ref.get();
    if (existing.exists && existing.data()?.ownerId !== uid) {
      return res.status(403).json({ error: 'Worker ownership mismatch' });
    }

    const cleanUrl =
      typeof comfyPublicUrl === 'string' && /^https?:\/\//i.test(comfyPublicUrl.trim())
        ? comfyPublicUrl.trim().slice(0, 300)
        : '';

    const payload = {
      ownerId: uid,
      name: String(name).slice(0, 120),
      gpuType: String(gpuType).slice(0, 64),
      vramGb: Number(vramGb) || 16,
      driveMounted: Boolean(driveMounted),
      drivePath: String(drivePath).slice(0, 200),
      comfyConnected: Boolean(comfyConnected),
      comfyPublicUrl: cleanUrl,
      installedModelsJson: String(installedModelsJson).slice(0, 15000),
      status: ['online', 'busy', 'offline'].includes(status) ? status : 'online',
      lastHeartbeat: now,
      createdAt: existing.exists ? existing.data().createdAt : now,
    };

    await ref.set(payload, { merge: true });
    return res.json({ ok: true, workerId: safeId, worker: payload });
  } catch (err) {
    console.error('Worker heartbeat error:', err);
    return res.status(500).json({ error: 'Failed to record worker heartbeat' });
  }
});

app.post('/api/worker/poll', verifyFirebaseUser, async (req, res) => {
  try {
    const uid = req.user.uid;
    const workerName = String(req.body?.workerName || 'Colab ComfyUI Worker').slice(0, 120);

    const snap = await db
      .collection('jobs')
      .where('ownerId', '==', uid)
      .where('status', '==', 'queued')
      .limit(10)
      .get();

    if (snap.empty) {
      return res.json({ job: null });
    }

    const docs = snap.docs.sort((a, b) =>
      String(a.data().createdAt || '').localeCompare(String(b.data().createdAt || ''))
    );
    const targetDoc = docs[0];
    const now = new Date().toISOString();
    const data = targetDoc.data();

    const msg =
      data.jobType === 'download_weight'
        ? `Colab ComfyUI 节点已接单，准备下载权重至 ${data.targetModelFolder || 'diffusion_models'}...`
        : `Colab 原版 ComfyUI (127.0.0.1:8188) 已接单，正在提交 /prompt 工作流...`;

    await targetDoc.ref.update({
      status: 'running',
      progress: 10,
      workerName,
      statusMessage: msg,
      updatedAt: now,
    });

    return res.json({
      job: {
        id: targetDoc.id,
        ...data,
        status: 'running',
        progress: 10,
        workerName,
        updatedAt: now,
      },
    });
  } catch (err) {
    console.error('Worker poll error:', err);
    return res.status(500).json({ error: 'Failed to poll jobs' });
  }
});

app.post('/api/worker/jobs/:jobId/update', verifyFirebaseUser, async (req, res) => {
  try {
    const uid = req.user.uid;
    const { jobId } = req.params;
    const ref = db.collection('jobs').doc(jobId);
    const snap = await ref.get();

    if (!snap.exists) {
      return res.status(404).json({ error: 'Job not found' });
    }
    if (snap.data()?.ownerId !== uid) {
      return res.status(403).json({ error: 'Not authorized to update this job' });
    }

    const {
      status,
      progress,
      statusMessage,
      outputDrivePath,
      workerName,
      resultText,
      previewMediaUrl,
      previewMediaType,
    } = req.body || {};

    const updateData = {
      updatedAt: new Date().toISOString(),
    };
    if (['queued', 'running', 'completed', 'failed'].includes(status)) {
      updateData.status = status;
    }
    if (typeof progress === 'number' && progress >= 0 && progress <= 100) {
      updateData.progress = Math.round(progress);
    }
    if (typeof statusMessage === 'string') {
      updateData.statusMessage = statusMessage.slice(0, 300);
    }
    if (typeof outputDrivePath === 'string') {
      updateData.outputDrivePath = outputDrivePath.slice(0, 300);
    }
    if (typeof workerName === 'string') {
      updateData.workerName = workerName.slice(0, 120);
    }
    if (typeof resultText === 'string') {
      updateData.resultText = resultText.slice(0, 6000);
    }
    if (typeof previewMediaUrl === 'string') {
      updateData.previewMediaUrl = previewMediaUrl.slice(0, 500);
    }
    if (['video', 'image', ''].includes(previewMediaType)) {
      updateData.previewMediaType = previewMediaType;
    }

    await ref.update(updateData);
    return res.json({ ok: true, jobId, updated: updateData });
  } catch (err) {
    console.error('Worker job update error:', err);
    return res.status(500).json({ error: 'Failed to update job' });
  }
});

const distDir = path.join(__dirname, 'dist');
app.use(express.static(distDir));
app.get('*', (_req, res) => {
  res.sendFile(path.join(distDir, 'index.html'));
});

const port = Number(process.env.PORT) || 8080;
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
app.listen(port, host, () => {
  console.log(`Server listening on http://localhost:${port}`);
});
