#!/usr/bin/env python3
"""
AI Cloud Studio — Unified GPU & Google Drive Backend Worker
Runs on Google Colab (or any Linux GPU host) with Google Drive mounted.
Manages BOTH:
  1. llama.cpp (llama-server CUDA) for Hugging Face GGUF multimodal (Image + Text) analysis
  2. ComfyUI (with ComfyUI-GGUF + symlinked Google Drive models) for Image/Video generation
All model caches (LLAMA_CACHE, HF_HOME, ComfyUI models) are strictly persisted to Google Drive.
"""

import asyncio
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import threading
import time
import urllib.request
import uuid
from aiohttp import web, ClientSession, WSMsgType

DRIVE_ROOT = os.environ.get("AI_STUDIO_DRIVE_ROOT", "/content/drive/MyDrive/AI_Studio")
COMFY_DIR = os.environ.get("COMFYUI_ROOT", "/content/ComfyUI")
CLOUD_URL = os.environ.get("AI_STUDIO_CLOUD_URL", "https://comfyui-cloud-469876426166.us-east1.run.app")
LLAMA_PORT = 8081
COMFY_PORT = 8189
WORKER_PORT = 8188

STATE = {
    "engine": "idle",  # idle | llama_starting | llama | comfy_starting | comfyui
    "active_model": "",
    "status_message": "就绪 — 可在网页端一键启动 llama.cpp 多模态模型或 ComfyUI",
    "llama_proc": None,
    "comfy_proc": None,
    "llama_log": "/tmp/studio_llama.log",
    "comfy_log": "/tmp/studio_comfy.log",
    "downloads": {},
}


def ensure_drive_layout():
    if not os.path.exists(os.path.dirname(DRIVE_ROOT)):
        return False
    for sub in [
        "llama_cache",
        "hf_cache/hub",
        "bin",
        "inputs",
        "outputs",
        "comfy_models/diffusion_models",
        "comfy_models/unet",
        "comfy_models/checkpoints",
        "comfy_models/text_encoders",
        "comfy_models/vae",
        "comfy_models/loras",
    ]:
        os.makedirs(os.path.join(DRIVE_ROOT, sub), exist_ok=True)
    os.environ["LLAMA_CACHE"] = os.path.join(DRIVE_ROOT, "llama_cache")
    os.environ["HF_HOME"] = os.path.join(DRIVE_ROOT, "hf_cache")
    os.environ["HUGGINGFACE_HUB_CACHE"] = os.path.join(DRIVE_ROOT, "hf_cache", "hub")
    os.environ["HF_HUB_ENABLE_HF_TRANSFER"] = "1"
    return True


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
    if which in ("all", "comfyui"):
        proc = STATE.get("comfy_proc")
        if proc and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except Exception:
                proc.kill()
        STATE["comfy_proc"] = None
    if which == "all":
        STATE["engine"] = "idle"
        STATE["active_model"] = ""


def ensure_llama_binary():
    drive_bin_dir = os.path.join(DRIVE_ROOT, "bin", "llama_cuda")
    local_bin_dir = "/content/llama_cuda"

    def _find(root):
        hits = glob.glob(os.path.join(root, "**", "llama-server"), recursive=True)
        return hits[0] if hits else None

    local_srv = _find(local_bin_dir)
    if local_srv:
        return local_srv

    cached_srv = _find(drive_bin_dir) if os.path.isdir(drive_bin_dir) else None
    if not cached_srv:
        STATE["status_message"] = "正在下载官方预编译 CUDA 版 llama.cpp（首次约 15 秒，后续缓存到网盘）..."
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
            b = next(
                (
                    a["browser_download_url"]
                    for a in assets
                    if "bin-ubuntu-cuda-12." in a["name"]
                    and "x64.tar.gz" in a["name"]
                    and a["name"].startswith("llama-")
                ),
                None,
            )
            c = next(
                (
                    a["browser_download_url"]
                    for a in assets
                    if "bin-ubuntu-cuda-12." in a["name"]
                    and "x64.tar.gz" in a["name"]
                    and a["name"].startswith("cudart-")
                ),
                None,
            )
            if b:
                bin_url, cudart_url = b, c
                break
        if not bin_url:
            raise RuntimeError("未找到 Ubuntu CUDA 12 x64 预编译包")
        os.makedirs(drive_bin_dir, exist_ok=True)
        for url in [u for u in (bin_url, cudart_url) if u]:
            tmp = "/tmp/" + os.path.basename(url)
            subprocess.run(["curl", "-sL", "-o", tmp, url], check=True)
            with tarfile.open(tmp, "r:gz") as tf:
                tf.extractall(drive_bin_dir)
            os.remove(tmp)

    if os.path.exists(local_bin_dir):
        shutil.rmtree(local_bin_dir)
    shutil.copytree(drive_bin_dir, local_bin_dir)
    srv = _find(local_bin_dir)
    os.chmod(srv, 0o755)
    return srv


def _start_llama_thread(hf_repo: str, ctx_size: int, kv_quant: str, flash_attn: bool, hf_token: str):
    try:
        ensure_drive_layout()
        stop_engine("all")
        STATE["engine"] = "llama_starting"
        STATE["active_model"] = hf_repo
        STATE["status_message"] = f"正在准备 CUDA 引擎并加载 {hf_repo}（权重自动存 Google Drive）..."

        srv = ensure_llama_binary()
        lib_dir = os.path.dirname(srv)
        env = os.environ.copy()
        env["LD_LIBRARY_PATH"] = f"{lib_dir}:{env.get('LD_LIBRARY_PATH', '')}"
        if hf_token:
            env["HF_TOKEN"] = hf_token

        cmd = [
            srv,
            "-hf",
            hf_repo,
            "--host",
            "127.0.0.1",
            "--port",
            str(LLAMA_PORT),
            "-ngl",
            "99",
            "--ctx-size",
            str(ctx_size),
            "--cache-type-k",
            kv_quant,
            "--cache-type-v",
            kv_quant,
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

        for _ in range(240):
            if proc.poll() is not None:
                tail = open(STATE["llama_log"], encoding="utf-8", errors="ignore").read()[-600:]
                STATE["engine"] = "idle"
                STATE["status_message"] = f"llama-server 启动失败: {tail}"
                return
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{LLAMA_PORT}/health", timeout=2) as r:
                    if r.status == 200:
                        STATE["engine"] = "llama"
                        STATE["status_message"] = f"已就绪：{hf_repo}（CUDA + FlashAttn，缓存位于 Google Drive）"
                        return
            except Exception:
                pass
            time.sleep(2)

        STATE["status_message"] = "模型下载或加载超时，请查看日志"
    except Exception as exc:
        STATE["engine"] = "idle"
        STATE["status_message"] = f"启动异常: {exc}"


def _start_comfy_thread():
    try:
        ensure_drive_layout()
        stop_engine("all")
        STATE["engine"] = "comfy_starting"
        STATE["active_model"] = "ComfyUI"
        STATE["status_message"] = "正在释放显存并启动原版 ComfyUI（models 软链接至 Google Drive）..."

        repo_dir = os.path.dirname(os.path.abspath(__file__))
        if not os.path.isdir(COMFY_DIR):
            subprocess.run(["git", "clone", "--depth", "1", "https://github.com/Comfy-Org/ComfyUI.git", COMFY_DIR], check=True)
            subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-r", os.path.join(COMFY_DIR, "requirements.txt")], check=False)

        # Symlink ComfyUI/models -> Google Drive so NOTHING ever downloads to local disk
        drive_models = os.path.join(DRIVE_ROOT, "comfy_models")
        local_models = os.path.join(COMFY_DIR, "models")
        if os.path.isdir(drive_models):
            if os.path.isdir(local_models) and not os.path.islink(local_models):
                shutil.rmtree(local_models)
            if not os.path.exists(local_models):
                os.symlink(drive_models, local_models)

        env = os.environ.copy()
        env["CLOUD_STUDIO_DRIVE_ROOT"] = DRIVE_ROOT
        env["COMFYUI_ROOT"] = COMFY_DIR
        proc = subprocess.Popen(
            [sys.executable, "main.py", "--listen", "127.0.0.1", "--port", str(COMFY_PORT), "--enable-cors-header", "*"],
            cwd=COMFY_DIR,
            env=env,
            stdout=open(STATE["comfy_log"], "w", encoding="utf-8"),
            stderr=subprocess.STDOUT,
        )
        STATE["comfy_proc"] = proc

        for _ in range(90):
            if proc.poll() is not None:
                STATE["engine"] = "idle"
                STATE["status_message"] = "ComfyUI 启动失败，请检查日志"
                return
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{COMFY_PORT}/system_stats", timeout=2) as r:
                    if r.status == 200:
                        STATE["engine"] = "comfyui"
                        STATE["status_message"] = "ComfyUI 生图/生视频引擎已就绪（模型强制存 Google Drive）"
                        return
            except Exception:
                pass
            time.sleep(2)
    except Exception as exc:
        STATE["engine"] = "idle"
        STATE["status_message"] = f"ComfyUI 启动异常: {exc}"


def _run_drive_download(task_id: str, url: str, folder: str, filename: str, hf_token: str):
    task = STATE["downloads"][task_id]
    try:
        ensure_drive_layout()
        target_dir = os.path.join(DRIVE_ROOT, "comfy_models", folder) if folder != "llama_cache" else os.path.join(DRIVE_ROOT, "llama_cache")
        os.makedirs(target_dir, exist_ok=True)
        if not filename:
            filename = url.split("?")[0].rstrip("/").split("/")[-1] or f"model_{task_id}.gguf"
        out_path = os.path.join(target_dir, filename)
        task["status"] = "downloading"
        task["targetPath"] = out_path

        cmd = ["curl", "-L", "-o", out_path]
        if hf_token:
            cmd += ["-H", f"Authorization: Bearer {hf_token}"]
        cmd.append(url)
        subprocess.run(cmd, check=True)
        task["status"] = "completed"
        task["sizeMb"] = round(os.path.getsize(out_path) / (1024 * 1024), 1)
    except Exception as exc:
        task["status"] = "failed"
        task["error"] = str(exc)


def list_drive_inventory():
    drive_ok = os.path.isdir(DRIVE_ROOT)
    models = []
    outputs = []
    if drive_ok:
        for group, base in [
            ("llama_cache", os.path.join(DRIVE_ROOT, "llama_cache")),
            ("comfy_models", os.path.join(DRIVE_ROOT, "comfy_models")),
        ]:
            if not os.path.isdir(base):
                continue
            for root, _, files in os.walk(base):
                for fn in files:
                    if fn.endswith((".gguf", ".safetensors", ".ckpt", ".pt", ".bin")):
                        full = os.path.join(root, fn)
                        rel = os.path.relpath(full, DRIVE_ROOT).replace("\\", "/")
                        models.append({
                            "name": fn,
                            "group": group,
                            "relPath": rel,
                            "sizeMb": round(os.path.getsize(full) / (1024 * 1024), 1),
                        })
        out_dir = os.path.join(DRIVE_ROOT, "outputs")
        if os.path.isdir(out_dir):
            for fn in sorted(os.listdir(out_dir), reverse=True)[:40]:
                full = os.path.join(out_dir, fn)
                if os.path.isfile(full):
                    ext = os.path.splitext(fn)[1].lower()
                    media_type = "video" if ext in (".mp4", ".webm", ".mov") else "image" if ext in (".png", ".jpg", ".jpeg", ".webp") else "other"
                    outputs.append({
                        "name": fn,
                        "mediaType": media_type,
                        "sizeMb": round(os.path.getsize(full) / (1024 * 1024), 2),
                        "previewUrl": f"/api/studio/drive/raw?path=outputs/{fn}",
                    })
    return {"driveMounted": drive_ok, "driveRoot": DRIVE_ROOT, "models": models, "outputs": outputs}


def create_app():
    app = web.Application(client_max_size=64 * 1024 * 1024)

    async def handle_status(_req):
        gpu = await asyncio.to_thread(detect_gpu_stats)
        ram = await asyncio.to_thread(detect_ram_stats)
        drive_ok = os.path.isdir(DRIVE_ROOT)
        return web.json_response({
            "ok": True,
            "engine": STATE["engine"],
            "activeModel": STATE["active_model"],
            "statusMessage": STATE["status_message"],
            "gpu": gpu,
            "ram": ram,
            "driveMounted": drive_ok,
            "driveRoot": DRIVE_ROOT,
            "driveDisk": disk_stats(DRIVE_ROOT) if drive_ok else None,
        })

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
            return web.json_response({"error": "Colab GPU 上的 llama.cpp 模型尚未启动，请先在网页点击「启动模型」。"}, status=400)
        body = await req.json()
        async with ClientSession() as session:
            async with session.post(f"http://127.0.0.1:{LLAMA_PORT}/v1/chat/completions", json=body, timeout=300) as resp:
                data = await resp.read()
                return web.Response(status=resp.status, body=data, content_type=resp.content_type)

    async def handle_colab_generate(req):
        """Run image generation directly on Colab GPU using diffusers (weights cached in Google Drive HF_HOME)."""
        body = await req.json()
        prompt = str(body.get("prompt") or "").strip()
        model_id = str(body.get("model") or "stabilityai/sdxl-turbo").strip()
        width = min(1280, max(256, int(body.get("width") or 512)))
        height = min(1280, max(256, int(body.get("height") or 512)))
        steps = min(30, max(1, int(body.get("steps") or 4)))
        if not prompt:
            return web.json_response({"error": "缺少 prompt 参数"}, status=400)

        def _gen():
            import base64
            import io
            ensure_drive_layout()
            # Free llama-server VRAM before loading diffusion pipeline
            if STATE["engine"] == "llama":
                stop_engine("llama")
            STATE["engine"] = "diffusers"
            STATE["active_model"] = model_id
            STATE["status_message"] = f"正在 Colab GPU 运行生图模型 {model_id}（权重缓存于 Google Drive）..."
            try:
                import torch
                from diffusers import AutoPipelineForText2Image
            except ImportError:
                subprocess.run([sys.executable, "-m", "pip", "install", "-q", "diffusers", "transformers", "accelerate", "safetensors"], check=True)
                import torch
                from diffusers import AutoPipelineForText2Image

            pipe = STATE.get("_diffusers_pipe")
            if pipe is None or STATE.get("_diffusers_model") != model_id:
                use_bf16 = torch.cuda.is_available() and torch.cuda.is_bf16_supported()
                dtype = torch.bfloat16 if (use_bf16 and "flux" in model_id.lower()) else torch.float16
                pipe = AutoPipelineForText2Image.from_pretrained(
                    model_id,
                    torch_dtype=dtype,
                    variant="fp16" if "turbo" in model_id.lower() else None,
                )
                pipe.enable_model_cpu_offload()
                STATE["_diffusers_pipe"] = pipe
                STATE["_diffusers_model"] = model_id

            guidance = 0.0 if "turbo" in model_id.lower() or "schnell" in model_id.lower() else 5.0
            img = pipe(prompt=prompt, width=width, height=height, num_inference_steps=steps, guidance_scale=guidance).images[0]
            buf = io.BytesIO()
            img.save(buf, format="PNG")
            out_name = f"colab_gen_{int(time.time())}.png"
            out_dir = os.path.join(DRIVE_ROOT, "outputs")
            if os.path.isdir(out_dir):
                img.save(os.path.join(out_dir, out_name))
            STATE["status_message"] = f"生图完成：{out_name}（已同步至 Google Drive）"
            return {
                "ok": True,
                "model": model_id,
                "mimeType": "image/png",
                "imageDataUrl": "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("utf-8"),
                "savedDrivePath": os.path.join(out_dir, out_name) if os.path.isdir(out_dir) else "",
            }

        try:
            result = await asyncio.to_thread(_gen)
            return web.json_response(result)
        except Exception as exc:
            STATE["status_message"] = f"Colab 生图失败: {exc}"
            return web.json_response({"error": f"Colab GPU 生图失败: {exc}"}, status=500)

    async def handle_comfy_start(_req):
        threading.Thread(target=_start_comfy_thread, daemon=True).start()
        return web.json_response({"ok": True, "engine": "comfy_starting"})

    async def handle_stop_all(_req):
        await asyncio.to_thread(stop_engine, "all")
        STATE["_diffusers_pipe"] = None
        STATE["_diffusers_model"] = ""
        STATE["status_message"] = "已释放全部 GPU 显存"
        return web.json_response({"ok": True, "engine": "idle"})

    async def handle_drive_inventory(_req):
        inv = await asyncio.to_thread(list_drive_inventory)
        inv["downloads"] = list(STATE["downloads"].values())[-20:]
        return web.json_response(inv)

    async def handle_drive_download(req):
        body = await req.json()
        url = str(body.get("url") or "").strip()
        folder = str(body.get("folder") or "llama_cache").strip()
        filename = str(body.get("filename") or "").strip()
        hf_token = str(body.get("hfToken") or "").strip()
        if not url.startswith("http"):
            return web.json_response({"error": "请输入有效的下载链接"}, status=400)
        task_id = uuid.uuid4().hex[:8]
        STATE["downloads"][task_id] = {
            "id": task_id,
            "url": url,
            "folder": folder,
            "filename": filename or url.split("/")[-1],
            "status": "queued",
        }
        threading.Thread(target=_run_drive_download, args=(task_id, url, folder, filename, hf_token), daemon=True).start()
        return web.json_response({"ok": True, "task": STATE["downloads"][task_id]})

    async def handle_drive_raw(req):
        rel = req.query.get("path", "").lstrip("/")
        full = os.path.realpath(os.path.join(DRIVE_ROOT, rel))
        if not full.startswith(os.path.realpath(DRIVE_ROOT)) or not os.path.isfile(full):
            return web.Response(status=404, text="Not found")
        return web.FileResponse(full)

    app.router.add_get("/api/studio/status", handle_status)
    app.router.add_post("/api/studio/llama/start", handle_llama_start)
    app.router.add_post("/api/studio/llama/chat", handle_llama_chat)
    app.router.add_post("/api/studio/generate", handle_colab_generate)
    app.router.add_post("/api/studio/comfy/start", handle_comfy_start)
    app.router.add_post("/api/studio/stop", handle_stop_all)
    app.router.add_get("/api/studio/drive/inventory", handle_drive_inventory)
    app.router.add_post("/api/studio/drive/download", handle_drive_download)
    app.router.add_get("/api/studio/drive/raw", handle_drive_raw)
    return app


def start_tunnel_and_pair():
    if not os.path.exists("/usr/local/bin/cloudflared"):
        subprocess.run(
            ["curl", "-sL", "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64", "-o", "/usr/local/bin/cloudflared"],
            check=True,
        )
        os.chmod("/usr/local/bin/cloudflared", 0o755)
    log_path = "/tmp/studio_cf.log"
    subprocess.Popen(
        ["cloudflared", "tunnel", "--protocol", "http2", "--url", f"http://127.0.0.1:{WORKER_PORT}"],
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
    print(f"🌐 后端隧道已就绪: {public_url}", flush=True)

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
        print(f"ℹ️ 自动配对跳过（可在网页端手动粘贴上方隧道地址）: {info}", flush=True)

    def _hb():
        while True:
            time.sleep(45)
            _pair_once()

    threading.Thread(target=_hb, daemon=True).start()
    return public_url


def start_in_colab():
    ensure_drive_layout()
    start_tunnel_and_pair()
    def _serve():
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        app = create_app()
        runner = web.AppRunner(app)
        loop.run_until_complete(runner.setup())
        site = web.TCPSite(runner, "127.0.0.1", WORKER_PORT)
        loop.run_until_complete(site.start())
        print(f"🚀 AI Cloud Studio 统一后端已启动 (Port {WORKER_PORT})", flush=True)
        loop.run_forever()
    threading.Thread(target=_serve, daemon=True).start()


if __name__ == "__main__":
    ensure_drive_layout()
    start_tunnel_and_pair()
    web.run_app(create_app(), host="127.0.0.1", port=WORKER_PORT)
