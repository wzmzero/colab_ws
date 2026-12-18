"""
ComfyUI Cloud — High-Speed Modular ComfyUI Extension ("魔改不重构")

Optimizations for fast Colab access:
- Gzip compression + Cache-Control middleware on ComfyUI static assets & /object_info
- Non-blocking asyncio.to_thread() + TTL-cached resource monitor (never blocks ComfyUI event loop)
- Universal GGUF & third-party distilled weight manager (auto-searches & defaults to Google Drive)
- Inline Google Drive video/image preview & auto-archive
"""

import asyncio
import gc
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.request
import uuid
from pathlib import Path

WEB_DIRECTORY = "./web"

DRIVE_ROOT = os.environ.get("CLOUD_STUDIO_DRIVE_ROOT", "/content/drive/MyDrive/H3_Studio")
COMFY_ROOT = os.environ.get("COMFYUI_ROOT", "/content/ComfyUI")

ALLOWED_MODEL_FOLDERS = {
    "unet",
    "diffusion_models",
    "checkpoints",
    "text_encoders",
    "clip",
    "vae",
    "loras",
    "controlnet",
    "clip_vision",
    "upscale_models",
}

WEIGHT_EXTENSIONS = {".gguf", ".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".sft"}
STATIC_CACHE_EXTS = (".js", ".css", ".woff", ".woff2", ".ttf", ".svg", ".png", ".jpg", ".webp", ".ico")

_DOWNLOAD_TASKS = {}
_DOWNLOAD_LOCK = threading.Lock()
_RESOURCE_CACHE = {"ts": 0.0, "data": None}
_RESOURCE_CACHE_TTL = 8.0


def _ensure_drive_dirs():
    if os.path.exists(os.path.dirname(DRIVE_ROOT)):
        for sub in ["outputs", "refs"] + [f"models/{m}" for m in ALLOWED_MODEL_FOLDERS]:
            os.makedirs(os.path.join(DRIVE_ROOT, sub), exist_ok=True)


def _safe_resolve_under(base_dir: str, rel_path: str):
    base = Path(base_dir).resolve()
    target = (base / rel_path.lstrip("/")).resolve()
    if base != target and base not in target.parents:
        return None
    return target


def get_system_resources(force_refresh: bool = False):
    """Collect GPU, VRAM, RAM, Local Disk, and Google Drive metrics with TTL caching."""
    now = time.time()
    if not force_refresh and _RESOURCE_CACHE["data"] and (now - _RESOURCE_CACHE["ts"]) < _RESOURCE_CACHE_TTL:
        return _RESOURCE_CACHE["data"]

    gpu = {
        "available": False,
        "name": "No GPU detected",
        "vramUsedGb": 0.0,
        "vramTotalGb": 0.0,
        "vramPercent": 0,
        "utilPercent": 0,
        "tempC": 0,
    }
    try:
        out = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu",
                "--format=csv,noheader,nounits",
            ],
            text=True,
            timeout=2,
        ).strip()
        if out:
            first_line = out.splitlines()[0]
            name, used_mb, total_mb, util, temp = [x.strip() for x in first_line.split(",")]
            used_gb = round(float(used_mb) / 1024, 2)
            total_gb = round(float(total_mb) / 1024, 2)
            gpu = {
                "available": True,
                "name": name,
                "vramUsedGb": used_gb,
                "vramTotalGb": total_gb,
                "vramPercent": round((used_gb / total_gb) * 100) if total_gb > 0 else 0,
                "utilPercent": int(float(util)),
                "tempC": int(float(temp)),
            }
    except Exception:
        pass

    ram = {"usedGb": 0.0, "totalGb": 0.0, "percent": 0}
    try:
        mem = {}
        with open("/proc/meminfo", encoding="utf-8") as f:
            for line in f:
                k, v = line.split(":", 1)
                mem[k.strip()] = int(v.strip().split()[0])
        total_kb = mem.get("MemTotal", 0)
        avail_kb = mem.get("MemAvailable", 0)
        used_kb = max(0, total_kb - avail_kb)
        if total_kb > 0:
            ram = {
                "usedGb": round(used_kb / (1024 ** 2), 2),
                "totalGb": round(total_kb / (1024 ** 2), 2),
                "percent": round((used_kb / total_kb) * 100),
            }
    except Exception:
        pass

    def _disk_stats(path_str: str):
        try:
            u = shutil.disk_usage(path_str)
            total = round(u.total / (1024 ** 3), 1)
            used = round(u.used / (1024 ** 3), 1)
            free = round(u.free / (1024 ** 3), 1)
            return {
                "path": path_str,
                "usedGb": used,
                "freeGb": free,
                "totalGb": total,
                "percent": round((u.used / u.total) * 100) if u.total > 0 else 0,
            }
        except OSError:
            return {"path": path_str, "usedGb": 0.0, "freeGb": 0.0, "totalGb": 0.0, "percent": 0}

    local_root = "/content" if os.path.exists("/content") else "/"
    drive_mounted = os.path.exists("/content/drive/MyDrive") or os.path.exists(DRIVE_ROOT)
    gguf_installed = os.path.isdir(os.path.join(COMFY_ROOT, "custom_nodes", "ComfyUI-GGUF"))

    result = {
        "gpu": gpu,
        "ram": ram,
        "localDisk": _disk_stats(local_root),
        "driveMounted": drive_mounted,
        "driveDisk": _disk_stats(DRIVE_ROOT) if drive_mounted else None,
        "driveRoot": DRIVE_ROOT,
        "ggufSupport": gguf_installed,
        "timestamp": int(now),
    }
    _RESOURCE_CACHE["ts"] = now
    _RESOURCE_CACHE["data"] = result
    return result


def scan_installed_weights():
    """Scan all third-party .gguf / .safetensors / .ckpt weights across Google Drive and local ComfyUI."""
    results = []
    roots = [
        ("gdrive", os.path.join(DRIVE_ROOT, "models")),
        ("local", os.path.join(COMFY_ROOT, "models")),
    ]
    for location, base in roots:
        if not os.path.isdir(base):
            continue
        for folder in sorted(ALLOWED_MODEL_FOLDERS):
            folder_path = os.path.join(base, folder)
            if not os.path.isdir(folder_path):
                continue
            for root, _dirs, files in os.walk(folder_path):
                for fname in files:
                    ext = os.path.splitext(fname)[1].lower()
                    if ext not in WEIGHT_EXTENSIONS:
                        continue
                    full_path = os.path.join(root, fname)
                    rel_path = os.path.relpath(full_path, base).replace("\\", "/")
                    try:
                        size_gb = round(os.path.getsize(full_path) / (1024 ** 3), 2)
                    except OSError:
                        size_gb = 0.0
                    results.append({
                        "name": fname,
                        "format": ext.lstrip(".").upper(),
                        "folder": folder,
                        "location": location,
                        "relPath": rel_path,
                        "fullPath": full_path,
                        "sizeGb": size_gb,
                    })
    results.sort(key=lambda x: (x["folder"], x["name"]))
    return results


def _list_drive_files_sync(subdir: str):
    target_dir = os.path.join(DRIVE_ROOT, subdir)
    if not os.path.isdir(target_dir):
        return {"files": [], "driveMounted": False}

    items = []
    for root, _dirs, files in os.walk(target_dir):
        for fname in files:
            if fname.startswith("."):
                continue
            full_path = os.path.join(root, fname)
            rel_path = os.path.relpath(full_path, DRIVE_ROOT).replace("\\", "/")
            ext = os.path.splitext(fname)[1].lower()
            media_type = (
                "video" if ext in {".mp4", ".webm", ".mov", ".mkv"}
                else "image" if ext in {".png", ".jpg", ".jpeg", ".webp", ".gif"}
                else "model" if ext in WEIGHT_EXTENSIONS
                else "other"
            )
            try:
                st = os.stat(full_path)
                items.append({
                    "name": fname,
                    "relPath": rel_path,
                    "fullPath": full_path,
                    "sizeMb": round(st.st_size / (1024 * 1024), 2),
                    "mtime": int(st.st_mtime),
                    "mediaType": media_type,
                    "previewUrl": f"/cloud_studio/drive/media?path={rel_path}" if media_type in {"video", "image"} else "",
                })
            except OSError:
                continue
    items.sort(key=lambda x: x["mtime"], reverse=True)
    return {"files": items[:100], "driveMounted": True}


def _sync_outputs_sync():
    src_dir = os.path.join(COMFY_ROOT, "output")
    dst_dir = os.path.join(DRIVE_ROOT, "outputs")
    if not os.path.isdir(src_dir):
        return {"copied": 0, "message": "ComfyUI output 目录为空"}
    os.makedirs(dst_dir, exist_ok=True)
    copied = 0
    for root, _dirs, files in os.walk(src_dir):
        for fname in files:
            if fname.startswith("."):
                continue
            src = os.path.join(root, fname)
            dst = os.path.join(dst_dir, fname)
            if not os.path.exists(dst) or os.path.getmtime(src) > os.path.getmtime(dst):
                shutil.copy2(src, dst)
                copied += 1
    return {"copied": copied, "driveOutputDir": dst_dir}


def _run_download_job(task_id: str, url: str, target_dir: str, filename: str, hf_token: str = ""):
    os.makedirs(target_dir, exist_ok=True)
    dst_path = os.path.join(target_dir, filename)
    with _DOWNLOAD_LOCK:
        _DOWNLOAD_TASKS[task_id]["status"] = "downloading"
        _DOWNLOAD_TASKS[task_id]["message"] = f"正在下载 {filename}..."

    try:
        aria2_bin = shutil.which("aria2c")
        if aria2_bin:
            cmd = [
                aria2_bin,
                "-x", "8",
                "-s", "8",
                "--summary-interval=2",
                "--console-log-level=notice",
                "-d", target_dir,
                "-o", filename,
            ]
            if hf_token:
                cmd.append(f"--header=Authorization: Bearer {hf_token}")
            cmd.append(url)
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
            )
            pct_re = re.compile(r"\((\d+)%\)")
            for line in proc.stdout:
                m = pct_re.search(line)
                if m:
                    pct = min(99, max(1, int(m.group(1))))
                    with _DOWNLOAD_LOCK:
                        _DOWNLOAD_TASKS[task_id]["progress"] = pct
                        _DOWNLOAD_TASKS[task_id]["message"] = line.strip()[:140]
            rc = proc.wait()
            if rc != 0:
                raise RuntimeError(f"aria2c exited with code {rc}")
        else:
            req = urllib.request.Request(url)
            if hf_token:
                req.add_header("Authorization", f"Bearer {hf_token}")
            with urllib.request.urlopen(req, timeout=60) as resp, open(dst_path, "wb") as out_f:
                total = int(resp.headers.get("Content-Length") or 0)
                done = 0
                while True:
                    chunk = resp.read(1024 * 1024)
                    if not chunk:
                        break
                    out_f.write(chunk)
                    done += len(chunk)
                    if total > 0:
                        with _DOWNLOAD_LOCK:
                            _DOWNLOAD_TASKS[task_id]["progress"] = min(99, int(done * 100 / total))

        with _DOWNLOAD_LOCK:
            _DOWNLOAD_TASKS[task_id]["status"] = "completed"
            _DOWNLOAD_TASKS[task_id]["progress"] = 100
            _DOWNLOAD_TASKS[task_id]["path"] = dst_path
            _DOWNLOAD_TASKS[task_id]["message"] = f"下载完成：{dst_path}"
    except Exception as exc:
        with _DOWNLOAD_LOCK:
            _DOWNLOAD_TASKS[task_id]["status"] = "error"
            _DOWNLOAD_TASKS[task_id]["message"] = f"下载失败：{str(exc)[:180]}"


# ---------------------------------------------------------------------------
# Native ComfyUI Custom Nodes
# ---------------------------------------------------------------------------

class LoadMediaFromGoogleDrive:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "drive_path": ("STRING", {"default": f"{DRIVE_ROOT}/refs/input.png"}),
            }
        }

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("local_path",)
    FUNCTION = "resolve_path"
    CATEGORY = "ComfyUICloud/GoogleDrive"

    def resolve_path(self, drive_path):
        resolved = drive_path.replace("gdrive://", "/content/drive/")
        if not os.path.exists(resolved):
            raise FileNotFoundError(f"Google Drive asset not found: {resolved}")
        return (resolved,)


class SaveOutputToGoogleDrive:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "source_file": ("STRING", {"default": ""}),
                "drive_output_dir": ("STRING", {"default": f"{DRIVE_ROOT}/outputs"}),
            }
        }

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("saved_drive_path",)
    FUNCTION = "copy_to_drive"
    OUTPUT_NODE = True
    CATEGORY = "ComfyUICloud/GoogleDrive"

    def copy_to_drive(self, source_file, drive_output_dir):
        os.makedirs(drive_output_dir, exist_ok=True)
        if source_file and os.path.exists(source_file):
            dst = os.path.join(drive_output_dir, os.path.basename(source_file))
            shutil.copy2(source_file, dst)
            return (dst,)
        return (drive_output_dir,)


class GoogleDriveImageSaver:
    """Save ComfyUI IMAGE tensors directly into Google Drive (I2I / T2I)."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "images": ("IMAGE",),
                "filename_prefix": ("STRING", {"default": "cloud_img"}),
                "drive_output_dir": ("STRING", {"default": f"{DRIVE_ROOT}/outputs"}),
            }
        }

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("saved_drive_path",)
    FUNCTION = "save_images"
    OUTPUT_NODE = True
    CATEGORY = "ComfyUICloud/GoogleDrive"

    def save_images(self, images, filename_prefix="cloud_img", drive_output_dir=f"{DRIVE_ROOT}/outputs"):
        import numpy as np
        from PIL import Image

        os.makedirs(drive_output_dir, exist_ok=True)
        last_path = drive_output_dir
        ts = int(time.time())
        for idx, image in enumerate(images):
            arr = 255.0 * image.cpu().numpy()
            img = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))
            fname = f"{filename_prefix}_{ts}_{idx:02d}.png"
            dst = os.path.join(drive_output_dir, fname)
            img.save(dst, compress_level=4)
            last_path = dst
        return (last_path,)


NODE_CLASS_MAPPINGS = {
    "LoadMediaFromGoogleDrive": LoadMediaFromGoogleDrive,
    "SaveOutputToGoogleDrive": SaveOutputToGoogleDrive,
    "GoogleDriveImageSaver": GoogleDriveImageSaver,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "LoadMediaFromGoogleDrive": "Load Media (Google Drive)",
    "SaveOutputToGoogleDrive": "Save File Output (Google Drive)",
    "GoogleDriveImageSaver": "Save Image Tensor (Google Drive)",
}


# ---------------------------------------------------------------------------
# ComfyUI PromptServer Routes + Fast-Access Gzip & Cache Middleware
# ---------------------------------------------------------------------------

def _register_comfy_routes():
    try:
        from aiohttp import web
        from server import PromptServer
    except ImportError:
        return

    # Initialize Drive folders once at startup (never on hot request paths)
    threading.Thread(target=_ensure_drive_dirs, daemon=True).start()

    # Attach lightweight Gzip + static browser caching middleware for fast remote access
    @web.middleware
    async def fast_access_middleware(request, handler):
        resp = await handler(request)
        try:
            path_lower = request.path.lower()
            if (
                request.method == "GET"
                and isinstance(resp, web.StreamResponse)
                and not resp.prepared
            ):
                if path_lower.endswith(STATIC_CACHE_EXTS) and "Cache-Control" not in resp.headers:
                    resp.headers["Cache-Control"] = "public, max-age=86400"
                accept_enc = request.headers.get("Accept-Encoding", "")
                ct = (resp.content_type or "").lower()
                if (
                    "gzip" in accept_enc
                    and not resp.headers.get("Content-Encoding")
                    and (
                        path_lower.startswith("/object_info")
                        or path_lower.startswith("/cloud_studio/")
                        or "javascript" in ct
                        or "json" in ct
                        or "css" in ct
                    )
                ):
                    resp.enable_compression(force=web.ContentCoding.gzip)
        except Exception:
            pass
        return resp

    try:
        PromptServer.instance.app.middlewares.append(fast_access_middleware)
    except Exception:
        pass

    routes = PromptServer.instance.routes

    @routes.get("/cloud_studio/resources")
    async def cloud_studio_resources(_request):
        data = await asyncio.to_thread(get_system_resources, False)
        return web.json_response(data)

    @routes.post("/cloud_studio/vram/free")
    async def cloud_studio_free_vram(_request):
        def _free():
            gc.collect()
            try:
                import comfy.model_management as mm
                mm.unload_all_models()
                mm.soft_empty_cache()
            except Exception:
                pass
            try:
                import torch
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
            except Exception:
                pass
            return get_system_resources(force_refresh=True)

        data = await asyncio.to_thread(_free)
        return web.json_response({"ok": True, "resources": data})

    @routes.get("/cloud_studio/models/scan")
    async def cloud_studio_models_scan(_request):
        models = await asyncio.to_thread(scan_installed_weights)
        return web.json_response({"models": models})

    @routes.post("/cloud_studio/models/delete")
    async def cloud_studio_models_delete(request):
        data = await request.json()
        location = data.get("location", "")
        rel_path = str(data.get("relPath", ""))
        base = (
            os.path.join(DRIVE_ROOT, "models")
            if location == "gdrive"
            else os.path.join(COMFY_ROOT, "models")
            if location == "local"
            else None
        )
        if not base:
            return web.json_response({"error": "Invalid location"}, status=400)
        resolved = _safe_resolve_under(base, rel_path)
        if not resolved or not resolved.is_file() or resolved.suffix.lower() not in WEIGHT_EXTENSIONS:
            return web.json_response({"error": "Weight file not found"}, status=404)
        await asyncio.to_thread(resolved.unlink)
        return web.json_response({"ok": True, "deleted": rel_path})

    @routes.get("/cloud_studio/drive/files")
    async def cloud_studio_drive_files(request):
        subdir = request.rel_url.query.get("subdir", "outputs")
        if subdir not in {"outputs", "refs", "models"}:
            return web.json_response({"error": "Invalid subdir"}, status=400)
        result = await asyncio.to_thread(_list_drive_files_sync, subdir)
        return web.json_response(result)

    @routes.get("/cloud_studio/drive/media")
    async def cloud_studio_drive_media(request):
        rel = request.rel_url.query.get("path", "")
        resolved = _safe_resolve_under(DRIVE_ROOT, rel)
        if not resolved or not resolved.is_file():
            return web.Response(status=404, text="File not found")
        return web.FileResponse(path=str(resolved))

    @routes.post("/cloud_studio/download_weight")
    async def cloud_studio_download_weight(request):
        data = await request.json()
        url = str(data.get("url", "")).strip()
        folder = str(data.get("folder", "unet")).strip()
        save_to_drive = bool(data.get("saveToDrive", True))
        raw_name = str(data.get("filename", "")).strip()
        hf_token = str(data.get("hfToken", "")).strip()

        if not url.startswith(("https://", "http://")):
            return web.json_response({"error": "Invalid URL"}, status=400)
        if folder not in ALLOWED_MODEL_FOLDERS:
            return web.json_response({"error": "Invalid model folder"}, status=400)

        filename = os.path.basename(raw_name or url.split("/")[-1].split("?")[0])
        filename = re.sub(r"[^a-zA-Z0-9._-]", "_", filename) or "model.gguf"

        base = os.path.join(DRIVE_ROOT, "models") if save_to_drive else os.path.join(COMFY_ROOT, "models")
        target_dir = os.path.join(base, folder)

        task_id = uuid.uuid4().hex[:10]
        task = {
            "id": task_id,
            "filename": filename,
            "folder": folder,
            "saveToDrive": save_to_drive,
            "status": "queued",
            "progress": 0,
            "message": "任务已创建，准备启动高速下载...",
            "path": os.path.join(target_dir, filename),
            "createdAt": int(time.time()),
        }
        with _DOWNLOAD_LOCK:
            _DOWNLOAD_TASKS[task_id] = task

        threading.Thread(
            target=_run_download_job,
            args=(task_id, url, target_dir, filename, hf_token),
            daemon=True,
        ).start()
        return web.json_response({"ok": True, "task": task})

    @routes.get("/cloud_studio/downloads")
    async def cloud_studio_downloads(_request):
        with _DOWNLOAD_LOCK:
            tasks = sorted(_DOWNLOAD_TASKS.values(), key=lambda x: x["createdAt"], reverse=True)
        return web.json_response({"tasks": tasks[:20]})

    @routes.post("/cloud_studio/sync_outputs")
    async def cloud_studio_sync_outputs(_request):
        res = await asyncio.to_thread(_sync_outputs_sync)
        return web.json_response(res)


_register_comfy_routes()
