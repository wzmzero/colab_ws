"""
ComfyUI-CloudDrive-Studio Extension
Standard ComfyUI Custom Node + PromptServer API + Web Extension.

Features:
1. Native Google Drive nodes:
   - LoadMediaFromGoogleDrive: Resolve & validate Google Drive reference media paths
   - SaveOutputToGoogleDrive: Archive rendered video/file outputs into Google Drive
   - GoogleDriveImageSaver: Save ComfyUI IMAGE tensors directly to Google Drive (great for I2I)
2. PromptServer HTTP API routes (/cloud_studio/*):
   - GET  /cloud_studio/status          : Drive mount status, disk space, model counts
   - GET  /cloud_studio/drive/files     : List outputs, refs, or models in Google Drive
   - GET  /cloud_studio/drive/media     : Stream Drive video/image safely for inline preview
   - POST /cloud_studio/download_weight : Background aria2c/urllib weight download to Drive or ComfyUI
   - GET  /cloud_studio/downloads       : Poll real-time weight download progress
   - POST /cloud_studio/sync_outputs    : Copy ComfyUI /output files into Google Drive /outputs
3. Frontend Web Extension (WEB_DIRECTORY = "./web"):
   - Adds Hailuo/MiniMax H3-style Quick Studio overlay, Weight Downloader drawer,
     and Google Drive Video/Image Gallery right inside the original ComfyUI UI.
"""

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
    "diffusion_models",
    "checkpoints",
    "text_encoders",
    "vae",
    "loras",
    "controlnet",
    "clip_vision",
}

_DOWNLOAD_TASKS = {}
_DOWNLOAD_LOCK = threading.Lock()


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


def _run_download_job(task_id: str, url: str, target_dir: str, filename: str):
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
                url,
            ]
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
            def _reporthook(block_num, block_size, total_size):
                if total_size > 0:
                    pct = min(99, int(block_num * block_size * 100 / total_size))
                    with _DOWNLOAD_LOCK:
                        _DOWNLOAD_TASKS[task_id]["progress"] = pct

            urllib.request.urlretrieve(url, dst_path, reporthook=_reporthook)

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
# ComfyUI Custom Nodes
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
    CATEGORY = "CloudStudio/GoogleDrive"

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
    CATEGORY = "CloudStudio/GoogleDrive"

    def copy_to_drive(self, source_file, drive_output_dir):
        os.makedirs(drive_output_dir, exist_ok=True)
        if source_file and os.path.exists(source_file):
            dst = os.path.join(drive_output_dir, os.path.basename(source_file))
            shutil.copy2(source_file, dst)
            return (dst,)
        return (drive_output_dir,)


class GoogleDriveImageSaver:
    """Save ComfyUI IMAGE tensor directly to Google Drive (works seamlessly with I2I / T2I)."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "images": ("IMAGE",),
                "filename_prefix": ("STRING", {"default": "h3_img"}),
                "drive_output_dir": ("STRING", {"default": f"{DRIVE_ROOT}/outputs"}),
            }
        }

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("saved_drive_path",)
    FUNCTION = "save_images"
    OUTPUT_NODE = True
    CATEGORY = "CloudStudio/GoogleDrive"

    def save_images(self, images, filename_prefix="h3_img", drive_output_dir=f"{DRIVE_ROOT}/outputs"):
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
# ComfyUI PromptServer Backend Routes (auto-registered when loaded by ComfyUI)
# ---------------------------------------------------------------------------

def _register_comfy_routes():
    try:
        from aiohttp import web
        from server import PromptServer
    except ImportError:
        return

    routes = PromptServer.instance.routes

    @routes.get("/cloud_studio/status")
    async def cloud_studio_status(_request):
        mounted = os.path.exists("/content/drive/MyDrive") or os.path.exists(DRIVE_ROOT)
        if mounted:
            _ensure_drive_dirs()
        model_counts = {}
        for folder in sorted(ALLOWED_MODEL_FOLDERS):
            cnt = 0
            for base in [os.path.join(DRIVE_ROOT, "models"), os.path.join(COMFY_ROOT, "models")]:
                p = os.path.join(base, folder)
                if os.path.isdir(p):
                    cnt += len([f for f in os.listdir(p) if not f.startswith(".")])
            model_counts[folder] = cnt

        disk_free_gb = 0.0
        try:
            usage = shutil.disk_usage(DRIVE_ROOT if mounted else "/content")
            disk_free_gb = round(usage.free / (1024 ** 3), 1)
        except OSError:
            pass

        return web.json_response({
            "driveMounted": mounted,
            "driveRoot": DRIVE_ROOT,
            "comfyRoot": COMFY_ROOT,
            "diskFreeGb": disk_free_gb,
            "modelCounts": model_counts,
        })

    @routes.get("/cloud_studio/drive/files")
    async def cloud_studio_drive_files(request):
        subdir = request.rel_url.query.get("subdir", "outputs")
        if subdir not in {"outputs", "refs", "models"}:
            return web.json_response({"error": "Invalid subdir"}, status=400)

        target_dir = os.path.join(DRIVE_ROOT, subdir)
        if not os.path.isdir(target_dir):
            return web.json_response({"files": [], "driveMounted": False})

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
                    else "model" if ext in {".safetensors", ".gguf", ".ckpt", ".pt", ".pth"}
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
        return web.json_response({"files": items[:100], "driveMounted": True})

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
        folder = str(data.get("folder", "diffusion_models")).strip()
        save_to_drive = bool(data.get("saveToDrive", True))
        raw_name = str(data.get("filename", "")).strip()

        if not url.startswith(("https://", "http://")):
            return web.json_response({"error": "Invalid URL"}, status=400)
        if folder not in ALLOWED_MODEL_FOLDERS:
            return web.json_response({"error": "Invalid model folder"}, status=400)

        filename = os.path.basename(raw_name or url.split("/")[-1].split("?")[0])
        filename = re.sub(r"[^a-zA-Z0-9._-]", "_", filename) or "model.safetensors"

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
            "message": "任务已创建，准备启动下载...",
            "path": os.path.join(target_dir, filename),
            "createdAt": int(time.time()),
        }
        with _DOWNLOAD_LOCK:
            _DOWNLOAD_TASKS[task_id] = task

        t = threading.Thread(
            target=_run_download_job,
            args=(task_id, url, target_dir, filename),
            daemon=True,
        )
        t.start()
        return web.json_response({"ok": True, "task": task})

    @routes.get("/cloud_studio/downloads")
    async def cloud_studio_downloads(_request):
        with _DOWNLOAD_LOCK:
            tasks = sorted(_DOWNLOAD_TASKS.values(), key=lambda x: x["createdAt"], reverse=True)
        return web.json_response({"tasks": tasks[:20]})

    @routes.post("/cloud_studio/sync_outputs")
    async def cloud_studio_sync_outputs(_request):
        src_dir = os.path.join(COMFY_ROOT, "output")
        dst_dir = os.path.join(DRIVE_ROOT, "outputs")
        if not os.path.isdir(src_dir):
            return web.json_response({"copied": 0, "message": "ComfyUI output 目录为空"})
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
        return web.json_response({"copied": copied, "driveOutputDir": dst_dir})


_register_comfy_routes()
