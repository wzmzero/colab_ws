#!/usr/bin/env python3
"""
ComfyUI Cloud Edition — Flexible Python Launcher for Google Colab.

Instead of hardcoding setup logic inside inflexible .ipynb cells, run this script
directly from any Colab cell (after drive.mount('/content/drive')):

    !git clone --depth 1 https://github.com/wzmzero/colab_ws.git /content/colab_ws || git -C /content/colab_ws pull
    !python3 /content/colab_ws/colab_launcher.py

Features:
- Detects GPU & VRAM automatically
- Initializes Google Drive persistent dirs (/content/drive/MyDrive/H3_Studio/{models/*,outputs,refs})
- Clones/updates original ComfyUI and writes extra_model_paths.yaml -> Google Drive
- Installs the comfyui_colab_adapter plugin (custom nodes + PromptServer API + Web UI extension)
- Launches original ComfyUI (127.0.0.1:8188) and exposes a Cloudflare Quick Tunnel URL
- Supports optional bridge sync with the Cloud Run H3 Cloud Studio portal
"""

import argparse
import os
import re
import shutil
import signal
import subprocess
import sys
import time
import urllib.request

DEFAULT_DRIVE_ROOT = "/content/drive/MyDrive/H3_Studio"
DEFAULT_COMFY_DIR = "/content/ComfyUI"
MODEL_SUBDIRS = [
    "diffusion_models",
    "checkpoints",
    "text_encoders",
    "vae",
    "loras",
    "controlnet",
    "clip_vision",
]


def run(cmd, cwd=None, check=True):
    print(f"[launcher] $ {' '.join(cmd)}", flush=True)
    return subprocess.run(cmd, cwd=cwd, check=check)


def detect_gpu():
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
            text=True,
        ).strip()
        name, vram_mb = [x.strip() for x in out.split(",")]
        return name, round(int(vram_mb) / 1024)
    except Exception:
        return "CPU/Unknown", 0


def setup_drive_dirs(drive_root: str):
    if not os.path.exists("/content/drive/MyDrive"):
        print(
            "[launcher] WARNING: /content/drive/MyDrive not found. "
            "Run `from google.colab import drive; drive.mount('/content/drive')` in Colab first.",
            flush=True,
        )
    for sub in ["outputs", "refs"] + [f"models/{m}" for m in MODEL_SUBDIRS]:
        os.makedirs(os.path.join(drive_root, sub), exist_ok=True)
    print(f"[launcher] Drive directories ready: {drive_root}", flush=True)


def install_comfyui_and_plugin(comfy_dir: str, drive_root: str, repo_dir: str, skip_deps: bool):
    if not skip_deps:
        if shutil.which("apt-get") and not shutil.which("aria2c"):
            run(["apt-get", "-qq", "update"], check=False)
            run(["apt-get", "-qq", "install", "-y", "aria2"], check=False)
        run([sys.executable, "-m", "pip", "install", "-q", "huggingface_hub", "hf_transfer", "requests"])

    if not os.path.isdir(comfy_dir):
        run(["git", "clone", "--depth", "1", "https://github.com/Comfy-Org/ComfyUI.git", comfy_dir])
    else:
        print(f"[launcher] Reusing existing ComfyUI at {comfy_dir}", flush=True)

    if not skip_deps:
        run([sys.executable, "-m", "pip", "install", "-q", "-r", os.path.join(comfy_dir, "requirements.txt")])

    # Install comfyui_colab_adapter plugin from this repo
    src_plugin = os.path.join(repo_dir, "comfyui_colab_adapter")
    dst_plugin = os.path.join(comfy_dir, "custom_nodes", "comfyui_colab_adapter")
    if os.path.isdir(src_plugin):
        if os.path.exists(dst_plugin):
            shutil.rmtree(dst_plugin)
        shutil.copytree(src_plugin, dst_plugin)
        print(f"[launcher] Installed ComfyUI plugin -> {dst_plugin}", flush=True)
    else:
        print(f"[launcher] WARNING: Plugin folder not found at {src_plugin}", flush=True)

    # Generate extra_model_paths.yaml so ComfyUI reads Google Drive weights natively
    yaml_lines = [
        "google_drive:",
        f"    base_path: {drive_root}/models/",
    ] + [f"    {m}: {m}/" for m in MODEL_SUBDIRS]
    yaml_path = os.path.join(comfy_dir, "extra_model_paths.yaml")
    with open(yaml_path, "w", encoding="utf-8") as f:
        f.write("\n".join(yaml_lines) + "\n")
    print(f"[launcher] Wrote {yaml_path}", flush=True)


def wait_for_comfy(port: int, timeout_sec: int = 120):
    url = f"http://127.0.0.1:{port}/system_stats"
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            time.sleep(2)
    return False


def start_cloudflare_tunnel(port: int):
    cf_bin = shutil.which("cloudflared") or "/usr/local/bin/cloudflared"
    if not os.path.exists(cf_bin):
        print("[launcher] Installing cloudflared...", flush=True)
        run(
            [
                "curl",
                "-sL",
                "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64",
                "-o",
                cf_bin,
            ]
        )
        os.chmod(cf_bin, 0o755)

    log_path = "/tmp/cloudflared_comfy.log"
    proc = subprocess.Popen(
        [cf_bin, "tunnel", "--url", f"http://127.0.0.1:{port}"],
        stdout=open(log_path, "w", encoding="utf-8"),
        stderr=subprocess.STDOUT,
    )
    pattern = re.compile(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com")
    for _ in range(25):
        time.sleep(1.5)
        try:
            txt = open(log_path, encoding="utf-8", errors="ignore").read()
            m = pattern.search(txt)
            if m:
                return proc, m.group(0)
        except OSError:
            pass
    return proc, ""


def main():
    parser = argparse.ArgumentParser(description="Launch ComfyUI Cloud Edition on Colab with Google Drive")
    parser.add_argument("--drive-root", default=DEFAULT_DRIVE_ROOT, help="Google Drive workspace directory")
    parser.add_argument("--comfy-dir", default=DEFAULT_COMFY_DIR, help="Local ComfyUI install directory")
    parser.add_argument("--port", type=int, default=8188, help="ComfyUI port")
    parser.add_argument("--no-tunnel", action="store_true", help="Skip Cloudflare public tunnel")
    parser.add_argument("--skip-deps", action="store_true", help="Skip pip/apt install on reruns")
    parser.add_argument("--install-only", action="store_true", help="Install ComfyUI + plugin and exit")
    args = parser.parse_args()

    repo_dir = os.path.dirname(os.path.abspath(__file__))
    gpu_name, vram_gb = detect_gpu()
    print(f"[launcher] GPU detected: {gpu_name} ({vram_gb} GB VRAM)", flush=True)

    setup_drive_dirs(args.drive_root)
    install_comfyui_and_plugin(args.comfy_dir, args.drive_root, repo_dir, args.skip_deps)

    if args.install_only:
        print("[launcher] Install complete (--install-only).", flush=True)
        return

    env = os.environ.copy()
    env["CLOUD_STUDIO_DRIVE_ROOT"] = args.drive_root
    env["COMFYUI_ROOT"] = args.comfy_dir

    comfy_log = "/tmp/comfyui_server.log"
    comfy_proc = subprocess.Popen(
        [
            sys.executable,
            "main.py",
            "--listen",
            "127.0.0.1",
            "--port",
            str(args.port),
            "--enable-cors-header",
            "*",
        ],
        cwd=args.comfy_dir,
        env=env,
        stdout=open(comfy_log, "w", encoding="utf-8"),
        stderr=subprocess.STDOUT,
    )

    cf_proc = None

    def _shutdown(_sig, _frame):
        print("\n[launcher] Shutting down ComfyUI and tunnel...", flush=True)
        for p in (cf_proc, comfy_proc):
            if p and p.poll() is None:
                p.terminate()
        sys.exit(0)

    signal.signal(signal.SIGINT, _shutdown)
    signal.signal(signal.SIGTERM, _shutdown)

    print(f"[launcher] Waiting for ComfyUI on port {args.port}...", flush=True)
    if wait_for_comfy(args.port):
        print(f"[launcher] ComfyUI is LIVE at http://127.0.0.1:{args.port}", flush=True)
    else:
        print(f"[launcher] ComfyUI startup timed out. Inspect {comfy_log}", flush=True)

    if not args.no_tunnel:
        cf_proc, public_url = start_cloudflare_tunnel(args.port)
        if public_url:
            print("=" * 68, flush=True)
            print(f"ComfyUI Cloud Edition 公网访问地址: {public_url}", flush=True)
            print("右上角自带: ✨海螺极简模式 | ⬇️权重下载器 | 📁Google Drive 视频预览", flush=True)
            print("=" * 68, flush=True)
        else:
            print("[launcher] Cloudflare tunnel URL not detected; check /tmp/cloudflared_comfy.log", flush=True)

    # Keep foreground alive so Colab cell stays running until user stops it
    comfy_proc.wait()


if __name__ == "__main__":
    main()
