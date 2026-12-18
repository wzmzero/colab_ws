#!/usr/bin/env python3
"""
AI Cloud Studio — Colab L4 GPU Inference Worker
- ONLY model weights are persisted on Google Drive (LLAMA_CACHE + HF_HOME).
- Inputs & generated outputs (text, images, MP4 videos) are returned directly to the website/API
  without cluttering Google Drive disk.
- Exposes real-time model download/loading progress & live log tail via /api/studio/status.
- Supports:
  1. llama.cpp CUDA (Hugging Face GGUF multimodal Image + Text analysis)
  2. Video & Image generation on Colab L4 GPU (MiniMax Video / LTX-Video / Wan2.1 / FLUX / SDXL-Turbo)
"""

import asyncio
import base64
import glob
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.request
from aiohttp import web, ClientSession

DRIVE_ROOT = os.environ.get("AI_STUDIO_DRIVE_ROOT", "/content/drive/MyDrive/AI_Studio")
# Default weights to Colab local NVMe SSD for 300-800 MB/s download & instant VRAM loading (10x faster than Drive FUSE)
WEIGHTS_ROOT = os.environ.get("AI_STUDIO_WEIGHTS_ROOT", "/content/ai_studio_weights")
CLOUD_URL = os.environ.get("AI_STUDIO_CLOUD_URL", "https://comfyui-cloud-469876426166.us-east1.run.app")
LLAMA_PORT = 8081
WORKER_PORT = 8188

STATE = {
    "engine": "idle",  # idle | llama_starting | llama | generating
    "active_model": "",
    "status_message": "就绪 — 权重极速缓存在 Colab 本地 NVMe SSD，成功作品自动存 Google Drive",
    "llama_proc": None,
    "llama_log": "/tmp/studio_llama.log",
    "gen_log": "/tmp/studio_gen.log",
    "progress": {
        "active": False,
        "stage": "idle",
        "percent": 0,
        "model": "",
        "detail": "",
        "logTail": [],
    },
    "download_jobs": {},  # job_id -> { id, modelId, category, status, percent, downloadedMb, totalMb, detail, targetPath }
    "_pipe": None,
    "_pipe_model": "",
    "_pipe_kind": "",
}


def ensure_weights_only_drive():
    """Prepare ultra-fast Colab local NVMe SSD weight directories (and Drive outputs dir if mounted)."""
    for sub in ["llama_cache", "hf_cache/hub", "bin", "vlm", "video", "image", "custom"]:
        os.makedirs(os.path.join(WEIGHTS_ROOT, sub), exist_ok=True)
    os.environ["LLAMA_CACHE"] = os.path.join(WEIGHTS_ROOT, "llama_cache")
    os.environ["HF_HOME"] = os.path.join(WEIGHTS_ROOT, "hf_cache")
    os.environ["HUGGINGFACE_HUB_CACHE"] = os.path.join(WEIGHTS_ROOT, "hf_cache", "hub")
    os.environ["HF_HUB_ENABLE_HF_TRANSFER"] = "1"
    if os.path.exists(os.path.dirname(DRIVE_ROOT)):
        os.makedirs(os.path.join(DRIVE_ROOT, "outputs"), exist_ok=True)
    return True


def _tail_log(path, max_lines=10):
    if not path or not os.path.isfile(path):
        return []
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            lines = [ln.strip() for ln in f.read().replace("\r", "\n").splitlines() if ln.strip()]
            return lines[-max_lines:]
    except Exception:
        return []


def _parse_percent_from_lines(lines):
    for ln in reversed(lines):
        m = re.search(r"(\d{1,3})%", ln)
        if m:
            return min(100, max(0, int(m.group(1))))
    return None


def _update_progress(active, stage, model="", detail="", percent=None, log_path=None):
    tail = _tail_log(log_path) if log_path else STATE["progress"].get("logTail", [])
    if percent is None:
        parsed = _parse_percent_from_lines(tail)
        percent = parsed if parsed is not None else STATE["progress"].get("percent", 0)
    STATE["progress"] = {
        "active": active,
        "stage": stage,
        "percent": percent,
        "model": model or STATE["active_model"],
        "detail": detail,
        "logTail": tail,
    }


def detect_gpu_stats():
    try:
        out = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu",
                "--format=csv,noheader,nounits",
            ],
            text=True,
            timeout=4,
        ).strip()
        if out:
            p = [x.strip() for x in out.splitlines()[0].split(",")]
            used_gb = round(float(p[1]) / 1024.0, 2)
            total_gb = round(float(p[2]) / 1024.0, 2)
            return {
                "available": True,
                "name": p[0],
                "vramUsedGb": used_gb,
                "vramTotalGb": total_gb,
                "vramPercent": round((used_gb / total_gb) * 100, 1) if total_gb > 0 else 0,
                "utilPercent": int(float(p[3])),
                "tempC": int(float(p[4])),
            }
    except Exception:
        pass
    return {
        "available": False,
        "name": "未检测到 GPU",
        "vramUsedGb": 0,
        "vramTotalGb": 0,
        "vramPercent": 0,
        "utilPercent": 0,
        "tempC": 0,
    }


def detect_ram_stats():
    try:
        mem = {}
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                parts = line.split()
                if len(parts) >= 2:
                    mem[parts[0].rstrip(":")] = int(parts[1])
        total_gb = round(mem.get("MemTotal", 0) / (1024 * 1024), 2)
        avail_gb = round(mem.get("MemAvailable", 0) / (1024 * 1024), 2)
        used_gb = round(max(0.0, total_gb - avail_gb), 2)
        return {
            "usedGb": used_gb,
            "totalGb": total_gb,
            "percent": round((used_gb / total_gb) * 100, 1) if total_gb > 0 else 0,
        }
    except Exception:
        return {"usedGb": 0, "totalGb": 0, "percent": 0}


def disk_stats(path):
    try:
        u = shutil.disk_usage(path)
        return {
            "path": path,
            "usedGb": round(u.used / (1024**3), 2),
            "freeGb": round(u.free / (1024**3), 2),
            "totalGb": round(u.total / (1024**3), 2),
            "percent": round((u.used / u.total) * 100, 1) if u.total else 0,
        }
    except Exception:
        return None


def _guess_weight_category(rel_path: str, name: str) -> str:
    low = (rel_path + "/" + name).lower()
    if rel_path.startswith("vlm/") or rel_path.startswith("llama_cache/") or any(k in low for k in ["qwen", "gemma", "llama", "minicpm", "vl", "instruct"]):
        return "vlm"
    if rel_path.startswith("video/") or any(k in low for k in ["minimax", "ltx", "wan", "video", "cogvideo", "hunyuan"]):
        return "video"
    if rel_path.startswith("image/") or any(k in low for k in ["flux", "sdxl", "ssd", "diffusion", "stable-diffusion"]):
        return "image"
    return "custom"


def list_drive_weights():
    """List ONLY cached weight files/repos on Google Drive, grouped by category (vlm/video/image/custom)."""
    weights = []
    if not os.path.isdir(WEIGHTS_ROOT):
        return weights

    # 1. Scan Hugging Face hub cached repos (models--org--repo)
    hf_hub = os.path.join(WEIGHTS_ROOT, "hf_cache", "hub")
    if os.path.isdir(hf_hub):
        for entry in os.listdir(hf_hub):
            if entry.startswith("models--"):
                full = os.path.join(hf_hub, entry)
                if not os.path.isdir(full):
                    continue
                repo_id = entry[len("models--"):].replace("--", "/", 1)
                total_bytes = 0
                for r, _, fs in os.walk(full):
                    for fn in fs:
                        try:
                            total_bytes += os.path.getsize(os.path.join(r, fn))
                        except OSError:
                            pass
                if total_bytes > 1024 * 1024:
                    weights.append({
                        "id": repo_id,
                        "name": repo_id,
                        "category": _guess_weight_category("hf_cache", repo_id),
                        "format": "HF Repo",
                        "relPath": f"hf_cache/hub/{entry}",
                        "sizeMb": round(total_bytes / (1024 * 1024), 1),
                    })

    # 2. Scan individual GGUF / safetensors weight files
    for root, _, files in os.walk(WEIGHTS_ROOT):
        if "hf_cache" in root or "/bin/" in root.replace("\\", "/"):
            continue
        for fn in files:
            if fn.endswith((".gguf", ".safetensors", ".bin", ".pt", ".ckpt")):
                full = os.path.join(root, fn)
                rel = os.path.relpath(full, WEIGHTS_ROOT).replace("\\", "/")
                weights.append({
                    "id": full if fn.endswith(".gguf") else fn,
                    "name": fn,
                    "category": _guess_weight_category(rel, fn),
                    "format": os.path.splitext(fn)[1].lstrip(".").upper(),
                    "relPath": rel,
                    "sizeMb": round(os.path.getsize(full) / (1024 * 1024), 1),
                })
    return sorted(weights, key=lambda x: (x["category"], -x["sizeMb"]))


def _download_model_thread(job_id: str, model_id: str, category: str, source_url: str, hf_token: str):
    job = STATE["download_jobs"][job_id]
    try:
        ensure_weights_only_drive()
        job["status"] = "downloading"
        job["percent"] = 5
        job["detail"] = f"准备下载 {model_id} 到 Google Drive ({category})..."
        _update_progress(True, "downloading_weights", model_id, job["detail"], 5)

        if source_url.startswith("http"):
            # Direct file download (.gguf / .safetensors) with live byte progress
            target_dir = os.path.join(WEIGHTS_ROOT, category if category in ("vlm", "video", "image", "custom") else "custom")
            os.makedirs(target_dir, exist_ok=True)
            fname = source_url.split("?")[0].rstrip("/").split("/")[-1] or f"{job_id}.gguf"
            out_path = os.path.join(target_dir, fname)
            job["targetPath"] = out_path

            headers = {"User-Agent": "ai-cloud-studio"}
            if hf_token:
                headers["Authorization"] = f"Bearer {hf_token}"
            req = urllib.request.Request(source_url, headers=headers)
            with urllib.request.urlopen(req, timeout=60) as resp, open(out_path, "wb") as out:
                total = int(resp.headers.get("Content-Length") or 0)
                job["totalMb"] = round(total / (1024 * 1024), 1) if total else 0
                downloaded = 0
                t0 = time.time()
                while True:
                    chunk = resp.read(1024 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
                    downloaded += len(chunk)
                    elapsed = max(0.1, time.time() - t0)
                    speed = round((downloaded / (1024 * 1024)) / elapsed, 1)
                    dl_mb = round(downloaded / (1024 * 1024), 1)
                    pct = min(99, int((downloaded / total) * 100)) if total else min(95, int(dl_mb % 95))
                    job["downloadedMb"] = dl_mb
                    job["speedMbps"] = speed
                    job["percent"] = pct
                    job["detail"] = f"{dl_mb} MB / {job['totalMb'] or '?'} MB ({speed} MB/s)"
                    _update_progress(True, "downloading_weights", model_id, job["detail"], pct)
        else:
            # Hugging Face repo download (supports org/repo or org/repo:Q4_K_M)
            repo_id = model_id.split(":")[0].strip()
            quant = model_id.split(":")[1].strip() if ":" in model_id else ""
            try:
                from huggingface_hub import snapshot_download, list_repo_files
            except ImportError:
                subprocess.run([sys.executable, "-m", "pip", "install", "-q", "huggingface_hub", "hf_transfer"], check=True)
                from huggingface_hub import snapshot_download, list_repo_files

            allow_patterns = None
            if quant:
                files = list_repo_files(repo_id, token=hf_token or None)
                matched = [f for f in files if quant.lower() in f.lower() and f.endswith(".gguf")]
                mmproj = [f for f in files if "mmproj" in f.lower() and f.endswith(".gguf")]
                allow_patterns = list(set(matched + mmproj[:1])) or [f"*{quant}*.gguf"]
                job["detail"] = f"正在下载 GGUF 权重 ({', '.join(allow_patterns)}) 至 Google Drive..."
            else:
                job["detail"] = f"正在下载 Hugging Face 仓库 {repo_id} 至 Google Drive..."
            job["percent"] = 25
            _update_progress(True, "downloading_weights", model_id, job["detail"], 25)

            local_dir = os.path.join(WEIGHTS_ROOT, category) if quant else None
            if local_dir:
                os.makedirs(local_dir, exist_ok=True)
                snapshot_download(
                    repo_id=repo_id,
                    allow_patterns=allow_patterns,
                    local_dir=local_dir,
                    token=hf_token or None,
                )
                job["targetPath"] = local_dir
            else:
                path = snapshot_download(repo_id=repo_id, token=hf_token or None)
                job["targetPath"] = path

        job["status"] = "completed"
        job["percent"] = 100
        job["detail"] = f"✅ 已下载并保存到 Google Drive ({category})"
        _update_progress(False, "ready", model_id, job["detail"], 100)
    except Exception as exc:
        job["status"] = "failed"
        job["detail"] = f"❌ 下载失败: {exc}"
        _update_progress(False, "error", model_id, job["detail"], 0)


def stop_engine(which="all"):
    if which in ("all", "llama"):
        proc = STATE.get("llama_proc")
        if proc and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except Exception:
                proc.kill()
        subprocess.run(["pkill", "-f", "llama-server"], check=False)
        STATE["llama_proc"] = None
    if which in ("all", "pipe"):
        STATE["_pipe"] = None
        STATE["_pipe_model"] = ""
        STATE["_pipe_kind"] = ""
        try:
            import torch
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:
            pass
    if which == "all":
        STATE["engine"] = "idle"
        STATE["active_model"] = ""
        _update_progress(False, "idle", "", "已释放全部 GPU 显存", 0)


def ensure_llama_binary():
    drive_bin_dir = os.path.join(WEIGHTS_ROOT, "bin", "llama_cuda")
    local_bin_dir = "/content/llama_cuda"

    def _find(root):
        hits = glob.glob(os.path.join(root, "**", "llama-server"), recursive=True)
        return hits[0] if hits else None

    local_srv = _find(local_bin_dir)
    if local_srv:
        return local_srv

    cached_srv = _find(drive_bin_dir) if os.path.isdir(drive_bin_dir) else None
    if not cached_srv:
        _update_progress(True, "downloading_engine", "llama.cpp CUDA", "正在下载官方预编译 CUDA 版 llama.cpp（首次约 15 秒）...", 15)
        req = urllib.request.Request(
            "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10",
            headers={"User-Agent": "ai-cloud-studio"},
        )
        releases = json.loads(urllib.request.urlopen(req, timeout=20).read().decode())
        bin_url, cudart_url = None, None
        for rel in releases:
            if not rel.get("tag_name", "").startswith("b"):
                continue
            assets = rel.get("assets", [])
            b = next((a["browser_download_url"] for a in assets if "bin-ubuntu-cuda-12." in a["name"] and "x64.tar.gz" in a["name"] and a["name"].startswith("llama-")), None)
            c = next((a["browser_download_url"] for a in assets if "bin-ubuntu-cuda-12." in a["name"] and "x64.tar.gz" in a["name"] and a["name"].startswith("cudart-")), None)
            if b:
                bin_url, cudart_url = b, c
                break
        if not bin_url:
            raise RuntimeError("未找到 Ubuntu CUDA 12 x64 预编译包")
        os.makedirs(drive_bin_dir, exist_ok=True)
        for idx, url in enumerate([u for u in (bin_url, cudart_url) if u]):
            tmp = "/tmp/" + os.path.basename(url)
            subprocess.run(["curl", "-sL", "-o", tmp, url], check=True)
            with tarfile.open(tmp, "r:gz") as tf:
                tf.extractall(drive_bin_dir)
            os.remove(tmp)
            _update_progress(True, "downloading_engine", "llama.cpp CUDA", f"引擎解压完成 ({idx+1}/2)", 35 + idx * 15)

    if os.path.exists(local_bin_dir):
        shutil.rmtree(local_bin_dir)
    shutil.copytree(drive_bin_dir, local_bin_dir)
    srv = _find(local_bin_dir)
    os.chmod(srv, 0o755)
    return srv


def _start_llama_thread(hf_repo: str, ctx_size: int, kv_quant: str, flash_attn: bool, hf_token: str):
    try:
        ensure_weights_only_drive()
        stop_engine("all")
        STATE["engine"] = "llama_starting"
        STATE["active_model"] = hf_repo
        STATE["status_message"] = f"正在下载/加载量化权重 {hf_repo} 到 Google Drive 缓存..."
        _update_progress(True, "downloading_weights", hf_repo, "正在从 Hugging Face 拉取量化权重至 Google Drive...", 10)

        srv = ensure_llama_binary()
        lib_dir = os.path.dirname(srv)
        env = os.environ.copy()
        env["LD_LIBRARY_PATH"] = f"{lib_dir}:{env.get('LD_LIBRARY_PATH', '')}"
        if hf_token:
            env["HF_TOKEN"] = hf_token

        cmd = [
            srv,
            "-hf", hf_repo,
            "--host", "127.0.0.1",
            "--port", str(LLAMA_PORT),
            "-ngl", "99",
            "--ctx-size", str(ctx_size),
            "--cache-type-k", kv_quant,
            "--cache-type-v", kv_quant,
            "--jinja",
        ]
        if flash_attn:
            cmd += ["--flash-attn", "on"]

        proc = subprocess.Popen(
            cmd,
            env=env,
            stdout=open(STATE["llama_log"], "w", encoding="utf-8"),
            stderr=subprocess.STDOUT,
        )
        STATE["llama_proc"] = proc

        for step in range(300):
            if proc.poll() is not None:
                tail = _tail_log(STATE["llama_log"], 8)
                STATE["engine"] = "idle"
                STATE["status_message"] = f"模型启动失败：{' | '.join(tail[-2:])}"
                _update_progress(False, "error", hf_repo, STATE["status_message"], 0, STATE["llama_log"])
                return
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{LLAMA_PORT}/health", timeout=2) as r:
                    if r.status == 200:
                        STATE["engine"] = "llama"
                        STATE["status_message"] = f"✅ 已就绪：{hf_repo}（权重缓存在 Google Drive）"
                        _update_progress(False, "ready", hf_repo, STATE["status_message"], 100, STATE["llama_log"])
                        return
            except Exception:
                pass
            tail = _tail_log(STATE["llama_log"], 8)
            last_line = tail[-1] if tail else "正在连接 Hugging Face 下载权重至 Google Drive..."
            stage = "loading_vram" if any("load" in l.lower() or "cuda" in l.lower() for l in tail[-3:]) else "downloading_weights"
            _update_progress(True, stage, hf_repo, last_line[:140], None, STATE["llama_log"])
            time.sleep(2)

        STATE["status_message"] = "下载或加载超时，请检查日志"
        _update_progress(False, "error", hf_repo, STATE["status_message"], 0, STATE["llama_log"])
    except Exception as exc:
        STATE["engine"] = "idle"
        STATE["status_message"] = f"启动异常: {exc}"
        _update_progress(False, "error", hf_repo, str(exc), 0)


def _is_video_model(model_id: str, media_type: str) -> bool:
    if media_type == "video":
        return True
    low = model_id.lower()
    return any(k in low for k in ["minimax", "ltx", "wan", "video", "cogvideo", "hunyuan", "mochi"])


def _ensure_diffusers_video_ready(model_id: str):
    """Ensure diffusers is installed AND new enough to include LTXPipeline / WanPipeline."""
    need_upgrade = False
    try:
        import diffusers
        if not (hasattr(diffusers, "LTXPipeline") and hasattr(diffusers, "WanPipeline")):
            need_upgrade = True
    except ImportError:
        need_upgrade = True

    if need_upgrade:
        _update_progress(True, "installing_deps", model_id, "检测到旧版 diffusers，正在自动升级至最新版（支持 LTX-Video / Wan2.1）...", 12)
        subprocess.run(
            [
                sys.executable, "-m", "pip", "install", "-q", "-U",
                "diffusers>=0.32.2", "transformers>=4.46.0", "accelerate",
                "safetensors", "imageio", "imageio-ffmpeg", "sentencepiece", "ftfy",
            ],
            check=True,
        )
        import importlib
        import diffusers
        importlib.reload(diffusers)

    import torch
    import diffusers
    from diffusers.utils import export_to_video
    return torch, diffusers, export_to_video


def _save_successful_output_to_drive(media_bytes: bytes, ext: str, meta: dict):
    """Persist output media + input/output metadata JSON to Google Drive ONLY when generation succeeds."""
    out_dir = os.path.join(DRIVE_ROOT, "outputs")
    if not os.path.exists(os.path.dirname(DRIVE_ROOT)):
        return None
    os.makedirs(out_dir, exist_ok=True)
    ts = time.strftime("%Y%m%d_%H%M%S")
    item_id = f"{ts}_{int(time.time() * 1000) % 10000:04d}"
    media_name = f"{item_id}.{ext}"
    media_path = os.path.join(out_dir, media_name)
    with open(media_path, "wb") as f:
        f.write(media_bytes)

    record = {
        "id": item_id,
        "filename": media_name,
        "mediaType": "video" if ext == "mp4" else "image",
        "sizeMb": round(len(media_bytes) / (1024 * 1024), 2),
        "createdAt": int(time.time() * 1000),
        "previewUrl": f"/api/v1/outputs/file?name={media_name}",
        **meta,
    }
    with open(os.path.join(out_dir, f"{item_id}.json"), "w", encoding="utf-8") as mf:
        json.dump(record, mf, ensure_ascii=False, indent=2)
    return record


def list_drive_outputs():
    out_dir = os.path.join(DRIVE_ROOT, "outputs")
    if not os.path.isdir(out_dir):
        return []
    items = []
    seen = set()
    for fn in sorted(os.listdir(out_dir), reverse=True):
        if fn.endswith(".json"):
            try:
                rec = json.load(open(os.path.join(out_dir, fn), encoding="utf-8"))
                media_fn = rec.get("filename", "")
                if media_fn and os.path.isfile(os.path.join(out_dir, media_fn)):
                    items.append(rec)
                    seen.add(media_fn)
            except Exception:
                pass
    for fn in sorted(os.listdir(out_dir), reverse=True):
        if fn in seen or not fn.endswith((".mp4", ".png", ".jpg", ".webp")):
            continue
        full = os.path.join(out_dir, fn)
        items.append({
            "id": os.path.splitext(fn)[0],
            "filename": fn,
            "mediaType": "video" if fn.endswith(".mp4") else "image",
            "sizeMb": round(os.path.getsize(full) / (1024 * 1024), 2),
            "createdAt": int(os.path.getmtime(full) * 1000),
            "previewUrl": f"/api/v1/outputs/file?name={fn}",
            "prompt": "",
            "model": "",
        })
    return items[:60]


def _run_generation_sync(prompt: str, model_id: str, media_type: str, width: int, height: int, steps: int, num_frames: int, fps: int):
    ensure_weights_only_drive()
    if STATE["engine"] == "llama":
        stop_engine("llama")

    is_video = _is_video_model(model_id, media_type)
    STATE["engine"] = "generating"
    STATE["active_model"] = model_id
    kind_label = "视频生成" if is_video else "图像生成"
    STATE["status_message"] = f"正在检查 Google Drive 权重并准备{kind_label}: {model_id}"
    _update_progress(True, "downloading_weights", model_id, f"正在准备 {model_id} ({kind_label})...", 15)

    torch, diffusers, export_to_video = _ensure_diffusers_video_ready(model_id)

    use_bf16 = torch.cuda.is_available() and torch.cuda.is_bf16_supported()
    dtype = torch.bfloat16 if use_bf16 else torch.float16

    pipe = STATE.get("_pipe")
    if pipe is None or STATE.get("_pipe_model") != model_id:
        _update_progress(True, "downloading_weights", model_id, f"正在下载/读取权重至 Google Drive ({os.environ.get('HF_HOME', '')})...", 35)
        low = model_id.lower()
        if is_video:
            if "ltx" in low and hasattr(diffusers, "LTXPipeline"):
                try:
                    import sentencepiece  # noqa: F401
                except ImportError:
                    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "sentencepiece", "protobuf"], check=True)
                from transformers import T5Tokenizer
                tok = T5Tokenizer.from_pretrained(model_id, subfolder="tokenizer", legacy=False)
                pipe = diffusers.LTXPipeline.from_pretrained(model_id, tokenizer=tok, torch_dtype=dtype)
            elif "wan" in low and hasattr(diffusers, "WanPipeline"):
                pipe = diffusers.WanPipeline.from_pretrained(model_id, torch_dtype=dtype)
            elif hasattr(diffusers, "DiffusionPipeline"):
                pipe = diffusers.DiffusionPipeline.from_pretrained(model_id, torch_dtype=dtype, trust_remote_code=True)
            else:
                raise RuntimeError(f"当前 diffusers 版本不支持视频模型 {model_id}")
        else:
            pipe = diffusers.AutoPipelineForText2Image.from_pretrained(
                model_id,
                torch_dtype=dtype,
                variant="fp16" if "turbo" in low else None,
            )
        if hasattr(pipe, "enable_model_cpu_offload"):
            pipe.enable_model_cpu_offload()
        else:
            pipe.to("cuda")
        STATE["_pipe"] = pipe
        STATE["_pipe_model"] = model_id
        STATE["_pipe_kind"] = "video" if is_video else "image"

    _update_progress(True, "inferencing", model_id, f"权重已加载到 L4 显存，正在执行 {steps} 步{kind_label}...", 72)

    if is_video:
        frames = pipe(
            prompt=prompt,
            width=width,
            height=height,
            num_frames=num_frames,
            num_inference_steps=steps,
        ).frames[0]
        _update_progress(True, "encoding", model_id, "推理成功，正在封装 MP4 并保存至 Google Drive...", 92)
        with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as tf:
            tmp_mp4 = tf.name
        try:
            export_to_video(frames, tmp_mp4, fps=fps)
            mp4_bytes = open(tmp_mp4, "rb").read()
        finally:
            if os.path.exists(tmp_mp4):
                os.remove(tmp_mp4)

        saved = _save_successful_output_to_drive(mp4_bytes, "mp4", {
            "prompt": prompt, "model": model_id, "width": width, "height": height, "steps": steps, "numFrames": num_frames, "fps": fps,
        })
        STATE["engine"] = "idle"
        STATE["status_message"] = f"✅ 视频生成成功（{len(mp4_bytes)/1024/1024:.2f} MB，已自动保存至 Google Drive）"
        _update_progress(False, "ready", model_id, STATE["status_message"], 100)
        return {
            "ok": True,
            "mediaType": "video",
            "model": model_id,
            "mimeType": "video/mp4",
            "videoDataUrl": "data:video/mp4;base64," + base64.b64encode(mp4_bytes).decode("utf-8"),
            "savedRecord": saved,
        }

    guidance = 0.0 if ("turbo" in model_id.lower() or "schnell" in model_id.lower()) else 5.0
    img = pipe(prompt=prompt, width=width, height=height, num_inference_steps=steps, guidance_scale=guidance).images[0]
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    png_bytes = buf.getvalue()
    saved = _save_successful_output_to_drive(png_bytes, "png", {
        "prompt": prompt, "model": model_id, "width": width, "height": height, "steps": steps,
    })
    STATE["engine"] = "idle"
    STATE["status_message"] = "✅ 图像生成成功（已自动保存至 Google Drive）"
    _update_progress(False, "ready", model_id, STATE["status_message"], 100)
    return {
        "ok": True,
        "mediaType": "image",
        "model": model_id,
        "mimeType": "image/png",
        "imageDataUrl": "data:image/png;base64," + base64.b64encode(png_bytes).decode("utf-8"),
        "savedRecord": saved,
    }


def create_app():
    app = web.Application(client_max_size=64 * 1024 * 1024)

    async def handle_status(_req):
        gpu = await asyncio.to_thread(detect_gpu_stats)
        ram = await asyncio.to_thread(detect_ram_stats)
        drive_ok = os.path.isdir(WEIGHTS_ROOT)
        if STATE["engine"] == "llama_starting":
            tail = _tail_log(STATE["llama_log"], 8)
            STATE["progress"]["logTail"] = tail
            parsed = _parse_percent_from_lines(tail)
            if parsed is not None:
                STATE["progress"]["percent"] = parsed
        return web.json_response({
            "ok": True,
            "engine": STATE["engine"],
            "activeModel": STATE["active_model"],
            "statusMessage": STATE["status_message"],
            "progress": STATE["progress"],
            "gpu": gpu,
            "ram": ram,
            "driveMounted": drive_ok,
            "weightsRoot": WEIGHTS_ROOT,
            "driveDisk": disk_stats(WEIGHTS_ROOT) if drive_ok else None,
            "cachedWeights": await asyncio.to_thread(list_drive_weights),
            "downloadJobs": list(STATE["download_jobs"].values())[-15:],
        })

    async def handle_model_download(req):
        import uuid
        body = await req.json()
        model_id = str(body.get("modelId") or "").strip()
        category = str(body.get("category") or "vlm").strip()
        source_url = str(body.get("sourceUrl") or "").strip()
        hf_token = str(body.get("hfToken") or "").strip()
        if not model_id and not source_url:
            return web.json_response({"error": "请填写模型仓库 ID 或直接下载链接"}, status=400)
        job_id = uuid.uuid4().hex[:8]
        STATE["download_jobs"][job_id] = {
            "id": job_id,
            "modelId": model_id or source_url.split("/")[-1],
            "category": category,
            "status": "queued",
            "percent": 0,
            "downloadedMb": 0,
            "totalMb": 0,
            "speedMbps": 0,
            "detail": "排队中...",
            "targetPath": "",
        }
        threading.Thread(
            target=_download_model_thread,
            args=(job_id, model_id or source_url.split("/")[-1], category, source_url, hf_token),
            daemon=True,
        ).start()
        return web.json_response({"ok": True, "job": STATE["download_jobs"][job_id]})

    async def handle_model_delete(req):
        body = await req.json()
        rel_path = str(body.get("relPath") or "").lstrip("/")
        if not rel_path:
            return web.json_response({"error": "缺少 relPath"}, status=400)
        target = os.path.realpath(os.path.join(WEIGHTS_ROOT, rel_path))
        if not target.startswith(os.path.realpath(WEIGHTS_ROOT)) or not os.path.exists(target):
            return web.json_response({"error": "权重文件不存在"}, status=404)
        if os.path.isdir(target):
            shutil.rmtree(target)
        else:
            os.remove(target)
        return web.json_response({"ok": True, "deleted": rel_path})

    async def handle_llama_start(req):
        body = await req.json()
        hf_repo = str(body.get("hfRepo") or "unsloth/Qwen2.5-VL-7B-Instruct-GGUF:Q4_K_M").strip()
        ctx_size = int(body.get("ctxSize") or 8192)
        kv_quant = str(body.get("kvQuant") or "q8_0")
        flash_attn = bool(body.get("flashAttn", True))
        hf_token = str(body.get("hfToken") or "").strip()
        threading.Thread(
            target=_start_llama_thread,
            args=(hf_repo, ctx_size, kv_quant, flash_attn, hf_token),
            daemon=True,
        ).start()
        return web.json_response({"ok": True, "engine": "llama_starting", "hfRepo": hf_repo})

    async def handle_llama_chat(req):
        if STATE["engine"] != "llama":
            return web.json_response({"error": "Colab GPU 上的 llama.cpp 模型尚未就绪，请先点击「加载模型」并等待进度条到 100%。"}, status=400)
        body = await req.json()
        async with ClientSession() as session:
            async with session.post(f"http://127.0.0.1:{LLAMA_PORT}/v1/chat/completions", json=body, timeout=300) as resp:
                data = await resp.read()
                return web.Response(status=resp.status, body=data, content_type=resp.content_type)

    async def handle_generate(req):
        body = await req.json()
        prompt = str(body.get("prompt") or "").strip()
        model_id = str(body.get("model") or "Lightricks/LTX-Video").strip()
        media_type = str(body.get("mediaType") or "auto").strip()
        width = min(1280, max(256, int(body.get("width") or 704)))
        height = min(1280, max(256, int(body.get("height") or 480)))
        steps = min(50, max(1, int(body.get("steps") or 20)))
        num_frames = min(97, max(9, int(body.get("numFrames") or 33)))
        fps = min(30, max(8, int(body.get("fps") or 16)))
        if not prompt:
            return web.json_response({"error": "缺少 prompt 参数"}, status=400)
        try:
            result = await asyncio.to_thread(
                _run_generation_sync, prompt, model_id, media_type, width, height, steps, num_frames, fps
            )
            return web.json_response(result)
        except Exception as exc:
            STATE["engine"] = "idle"
            STATE["status_message"] = f"生成失败: {exc}"
            _update_progress(False, "error", model_id, str(exc), 0)
            return web.json_response({"error": f"Colab GPU 生成失败: {exc}"}, status=500)

    async def handle_stop_all(_req):
        await asyncio.to_thread(stop_engine, "all")
        return web.json_response({"ok": True, "engine": "idle"})

    async def handle_list_outputs(_req):
        items = await asyncio.to_thread(list_drive_outputs)
        return web.json_response({"ok": True, "outputs": items, "driveMounted": os.path.isdir(DRIVE_ROOT)})

    async def handle_output_file(req):
        name = os.path.basename(req.query.get("name", ""))
        out_dir = os.path.realpath(os.path.join(DRIVE_ROOT, "outputs"))
        full = os.path.realpath(os.path.join(out_dir, name))
        if not name or not full.startswith(out_dir) or not os.path.isfile(full):
            return web.Response(status=404, text="Not found")
        return web.FileResponse(full)

    async def handle_delete_output(req):
        body = await req.json()
        name = os.path.basename(str(body.get("filename") or ""))
        out_dir = os.path.realpath(os.path.join(DRIVE_ROOT, "outputs"))
        full = os.path.realpath(os.path.join(out_dir, name))
        if not name or not full.startswith(out_dir):
            return web.json_response({"error": "无效文件名"}, status=400)
        if os.path.isfile(full):
            os.remove(full)
        meta_file = os.path.splitext(full)[0] + ".json"
        if os.path.isfile(meta_file):
            os.remove(meta_file)
        return web.json_response({"ok": True, "deleted": name})

    app.router.add_get("/api/studio/status", handle_status)
    app.router.add_post("/api/studio/models/download", handle_model_download)
    app.router.add_post("/api/studio/models/delete", handle_model_delete)
    app.router.add_post("/api/studio/llama/start", handle_llama_start)
    app.router.add_post("/api/studio/llama/chat", handle_llama_chat)
    app.router.add_post("/api/studio/generate", handle_generate)
    app.router.add_post("/api/studio/stop", handle_stop_all)
    app.router.add_get("/api/studio/outputs", handle_list_outputs)
    app.router.add_get("/api/studio/outputs/file", handle_output_file)
    app.router.add_post("/api/studio/outputs/delete", handle_delete_output)
    return app


def _pick_free_port(preferred: int = WORKER_PORT) -> int:
    import socket
    for port in [preferred, preferred + 1, preferred + 2, preferred + 3, 0]:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.bind(("127.0.0.1", port))
            chosen = s.getsockname()[1]
            s.close()
            return chosen
        except OSError:
            s.close()
    return preferred


def start_tunnel_and_pair(port: int = WORKER_PORT):
    # Clean up any previous cloudflared tunnel from an earlier cell run
    subprocess.run(["pkill", "-f", "cloudflared"], check=False)
    time.sleep(0.5)

    if not os.path.exists("/usr/local/bin/cloudflared"):
        subprocess.run(
            ["curl", "-sL", "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64", "-o", "/usr/local/bin/cloudflared"],
            check=True,
        )
        os.chmod("/usr/local/bin/cloudflared", 0o755)
    log_path = "/tmp/studio_cf.log"
    subprocess.Popen(
        ["cloudflared", "tunnel", "--protocol", "http2", "--url", f"http://127.0.0.1:{port}"],
        stdout=open(log_path, "w"),
        stderr=subprocess.STDOUT,
    )
    public_url = None
    for _ in range(30):
        time.sleep(1.5)
        txt = open(log_path, errors="ignore").read()
        m = re.search(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com", txt)
        if m:
            public_url = m.group(0)
            break
    if not public_url:
        print("❌ 隧道创建失败", flush=True)
        return None
    print(f"🌐 后端隧道已就绪 (Port {port}): {public_url}", flush=True)

    stop_hb = threading.Event()

    def _pair_once():
        try:
            import google.auth
            from google.auth.transport.requests import Request as GoogleAuthRequest

            creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/userinfo.profile"])
            creds.refresh(GoogleAuthRequest())
            gpu = detect_gpu_stats()
            payload = json.dumps({
                "backendUrl": public_url,
                "gpuName": gpu["name"],
                "vramTotalGb": gpu["vramTotalGb"],
                "driveMounted": os.path.isdir(DRIVE_ROOT),
            }).encode("utf-8")
            req = urllib.request.Request(
                f"{CLOUD_URL.rstrip('/')}/api/cloud/colab/register",
                data=payload,
                headers={"Content-Type": "application/json", "Authorization": f"Bearer {creds.token}"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=10) as r:
                info = json.loads(r.read().decode("utf-8"))
                return True, info.get("email", "")
        except Exception as e:
            return False, str(e)

    ok, info = _pair_once()
    if ok:
        print(f"✅ 已通过 Google 账号 ({info}) 自动配对到网站：{CLOUD_URL}", flush=True)
    else:
        print(f"ℹ️ 自动配对跳过（可在网页端手动填写上方隧道地址）: {info}", flush=True)

    def _hb():
        while not stop_hb.wait(45):
            _pair_once()

    threading.Thread(target=_hb, daemon=True).start()
    return public_url, stop_hb


def start_in_colab():
    ensure_weights_only_drive()

    # Stop previous in-kernel server if re-run in the same Colab session
    prev_cleanup = getattr(sys, "_ai_studio_cleanup", None)
    if callable(prev_cleanup):
        try:
            prev_cleanup()
            time.sleep(0.5)
        except Exception:
            pass

    port = _pick_free_port(WORKER_PORT)
    started_evt = threading.Event()
    server_holder = {}

    def _serve():
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        app = create_app()
        runner = web.AppRunner(app)
        loop.run_until_complete(runner.setup())
        site = web.TCPSite(runner, "127.0.0.1", port, reuse_address=True)
        loop.run_until_complete(site.start())
        server_holder["loop"] = loop
        server_holder["runner"] = runner
        started_evt.set()
        print(f"🚀 AI Cloud Studio L4 GPU 后端已启动 (Port {port} · 权重存 Colab 高速 SSD)", flush=True)
        try:
            loop.run_forever()
        finally:
            loop.run_until_complete(runner.cleanup())
            loop.close()

    threading.Thread(target=_serve, daemon=True).start()
    started_evt.wait(timeout=10)

    res = start_tunnel_and_pair(port)
    stop_hb = res[1] if isinstance(res, tuple) else None

    def _cleanup():
        if stop_hb:
            stop_hb.set()
        lp = server_holder.get("loop")
        if lp and lp.is_running():
            lp.call_soon_threadsafe(lp.stop)

    sys._ai_studio_cleanup = _cleanup


if __name__ == "__main__":
    ensure_weights_only_drive()
    port = _pick_free_port(WORKER_PORT)
    start_tunnel_and_pair(port)
    web.run_app(create_app(), host="127.0.0.1", port=port)
