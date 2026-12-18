#!/usr/bin/env python3
"""
ComfyUI Cloud — Fast-Access Python Launcher for Google Colab + Google Drive.

Recommended FASTEST way in Google Colab (uses Google's own high-speed built-in proxy):

    from google.colab import drive
    drive.mount('/content/drive')
    !git clone --depth 1 https://github.com/wzmzero/colab_ws.git /content/colab_ws || git -C /content/colab_ws pull
    import sys; sys.path.insert(0, '/content/colab_ws')
    import colab_launcher
    colab_launcher.start()

CLI mode (also supported):
    !python3 /content/colab_ws/colab_launcher.py --tunnel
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
]


def run(cmd, cwd=None, check=True):
    print(f"[comfyui-cloud] $ {' '.join(cmd)}", flush=True)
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
            "[comfyui-cloud] WARNING: /content/drive/MyDrive not mounted yet. "
            "Run `from google.colab import drive; drive.mount('/content/drive')` in Colab first.",
            flush=True,
        )
    for sub in ["outputs", "refs"] + [f"models/{m}" for m in MODEL_SUBDIRS]:
        os.makedirs(os.path.join(drive_root, sub), exist_ok=True)
    print(f"[comfyui-cloud] Drive directories ready: {drive_root}", flush=True)


def install_comfyui_stack(
    comfy_dir: str,
    drive_root: str,
    repo_dir: str,
    skip_deps: bool = False,
    with_manager: bool = False,
):
    if not skip_deps:
        if shutil.which("apt-get") and not shutil.which("aria2c"):
            run(["apt-get", "-qq", "update"], check=False)
            run(["apt-get", "-qq", "install", "-y", "aria2"], check=False)
        run([sys.executable, "-m", "pip", "install", "-q", "huggingface_hub", "hf_transfer", "requests", "gguf"])

    if not os.path.isdir(comfy_dir):
        run(["git", "clone", "--depth", "1", "https://github.com/Comfy-Org/ComfyUI.git", comfy_dir])
    else:
        print(f"[comfyui-cloud] Reusing existing ComfyUI at {comfy_dir}", flush=True)

    if not skip_deps:
        run([sys.executable, "-m", "pip", "install", "-q", "-r", os.path.join(comfy_dir, "requirements.txt")])

    custom_nodes_dir = os.path.join(comfy_dir, "custom_nodes")
    os.makedirs(custom_nodes_dir, exist_ok=True)

    # 1. Install ComfyUI-GGUF (lightweight, enables ANY third-party distilled .gguf weights)
    gguf_dir = os.path.join(custom_nodes_dir, "ComfyUI-GGUF")
    if not os.path.isdir(gguf_dir):
        run(["git", "clone", "--depth", "1", "https://github.com/city96/ComfyUI-GGUF.git", gguf_dir], check=False)
        req = os.path.join(gguf_dir, "requirements.txt")
        if os.path.isfile(req) and not skip_deps:
            run([sys.executable, "-m", "pip", "install", "-q", "-r", req], check=False)

    # 2. Optional ComfyUI-Manager (skipped by default for much faster frontend startup)
    if with_manager:
        mgr_dir = os.path.join(custom_nodes_dir, "ComfyUI-Manager")
        if not os.path.isdir(mgr_dir):
            run(["git", "clone", "--depth", "1", "https://github.com/ltdrdata/ComfyUI-Manager.git", mgr_dir], check=False)

    # 3. Install ComfyUI Cloud Extension (Gzip + Cache + Resource Monitor + GGUF Downloader + Drive Gallery)
    src_plugin = os.path.join(repo_dir, "comfyui_colab_adapter")
    dst_plugin = os.path.join(custom_nodes_dir, "comfyui_colab_adapter")
    if os.path.isdir(src_plugin):
        if os.path.exists(dst_plugin):
            shutil.rmtree(dst_plugin)
        shutil.copytree(src_plugin, dst_plugin)
        print(f"[comfyui-cloud] Installed ComfyUI Cloud plugin -> {dst_plugin}", flush=True)

    # 4. Write extra_model_paths.yaml mapping all Google Drive model dirs
    yaml_lines = [
        "google_drive:",
        f"    base_path: {drive_root}/models/",
    ] + [f"    {m}: {m}/" for m in MODEL_SUBDIRS]
    yaml_path = os.path.join(comfy_dir, "extra_model_paths.yaml")
    with open(yaml_path, "w", encoding="utf-8") as f:
        f.write("\n".join(yaml_lines) + "\n")
    print(f"[comfyui-cloud] Wrote {yaml_path}", flush=True)


def wait_for_comfy(port: int, timeout_sec: int = 120):
    url = f"http://127.0.0.1:{port}/system_stats"
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            time.sleep(1.5)
    return False


def start_cloudflare_tunnel(port: int):
    cf_bin = shutil.which("cloudflared") or "/usr/local/bin/cloudflared"
    if not os.path.exists(cf_bin):
        run([
            "curl", "-sL",
            "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64",
            "-o", cf_bin,
        ])
        os.chmod(cf_bin, 0o755)

    log_path = "/tmp/cloudflared_comfy.log"
    # Force --protocol http2 to avoid QUIC/UDP packet loss & stalls inside Colab containers
    proc = subprocess.Popen(
        [cf_bin, "tunnel", "--protocol", "http2", "--url", f"http://127.0.0.1:{port}"],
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


def start(
    drive_root: str = DEFAULT_DRIVE_ROOT,
    comfy_dir: str = DEFAULT_COMFY_DIR,
    port: int = 8188,
    use_colab_proxy: bool = True,
    use_tunnel: bool = False,
    with_manager: bool = False,
    skip_deps: bool = False,
    install_only: bool = False,
    block: bool = True,
):
    """Import-friendly entrypoint for Colab cells (enables Google's fast built-in proxy)."""
    repo_dir = os.path.dirname(os.path.abspath(__file__))
    gpu_name, vram_gb = detect_gpu()
    print(f"[comfyui-cloud] GPU detected: {gpu_name} ({vram_gb} GB VRAM)", flush=True)

    setup_drive_dirs(drive_root)
    install_comfyui_stack(comfy_dir, drive_root, repo_dir, skip_deps=skip_deps, with_manager=with_manager)

    if install_only:
        print("[comfyui-cloud] Install complete.", flush=True)
        return None

    env = os.environ.copy()
    env["CLOUD_STUDIO_DRIVE_ROOT"] = drive_root
    env["COMFYUI_ROOT"] = comfy_dir
    if os.path.isdir(drive_root):
        hf_home = os.path.join(drive_root, "hf_cache")
        llama_cache = os.path.join(drive_root, "llama_cache")
        os.makedirs(os.path.join(hf_home, "hub"), exist_ok=True)
        os.makedirs(llama_cache, exist_ok=True)
        env["HF_HOME"] = hf_home
        env["HUGGINGFACE_HUB_CACHE"] = os.path.join(hf_home, "hub")
        env["LLAMA_CACHE"] = llama_cache
        env["HF_HUB_ENABLE_HF_TRANSFER"] = "1"

    comfy_log = "/tmp/comfyui_server.log"
    comfy_proc = subprocess.Popen(
        [sys.executable, "main.py", "--listen", "127.0.0.1", "--port", str(port), "--enable-cors-header", "*"],
        cwd=comfy_dir,
        env=env,
        stdout=open(comfy_log, "w", encoding="utf-8"),
        stderr=subprocess.STDOUT,
    )

    cf_proc = None

    if wait_for_comfy(port):
        print(f"[comfyui-cloud] ComfyUI Cloud LIVE at http://127.0.0.1:{port}", flush=True)
    else:
        print(f"[comfyui-cloud] Startup timed out; inspect {comfy_log}", flush=True)

    # 1. Fastest access: Google Colab native high-speed proxy (runs directly inside Colab kernel)
    if use_colab_proxy:
        try:
            from google.colab import output as colab_output
            print("=" * 72, flush=True)
            print("⚡ 推荐极速入口（走 Google 官方高速代理，无需绕路，秒开）：", flush=True)
            colab_output.serve_kernel_port_as_window(
                port,
                anchor_text="👉 点击打开 ComfyUI Cloud（Google 官方高速代理）",
            )
            print("=" * 72, flush=True)
        except ImportError:
            # Running outside Colab kernel (e.g. CLI subprocess) — fall back to HTTP/2 tunnel
            use_tunnel = True

    # 2. Optional public HTTP/2 Cloudflare tunnel (for cross-device access & Cloud Run auto-pairing)
    public_url = None
    if use_tunnel:
        cf_proc, public_url = start_cloudflare_tunnel(port)
        if public_url:
            print(f"🌐 Cloudflare HTTP/2 公网地址: {public_url}", flush=True)
            _start_cloud_pairing_heartbeat(public_url, drive_root)

    if block:
        def _shutdown(_sig, _frame):
            print("\n[comfyui-cloud] Shutting down ComfyUI and tunnel...", flush=True)
            for p in (cf_proc, comfy_proc):
                if p and p.poll() is None:
                    p.terminate()
            sys.exit(0)

        try:
            signal.signal(signal.SIGINT, _shutdown)
            signal.signal(signal.SIGTERM, _shutdown)
        except ValueError:
            pass
        comfy_proc.wait()

    return comfy_proc


def _detect_gpu_brief():
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
            text=True,
            timeout=5,
        ).strip()
        if out:
            parts = [p.strip() for p in out.splitlines()[0].split(",")]
            return parts[0], round(float(parts[1]) / 1024.0, 1)
    except Exception:
        pass
    return "Colab GPU", 0.0


def _start_cloud_pairing_heartbeat(
    public_url: str,
    drive_root: str,
    cloud_url: str = "https://comfyui-cloud-469876426166.us-east1.run.app",
):
    """Automatically register this Colab worker to ComfyUI Cloud using Colab's Google OAuth session."""
    import threading

    def _register_once():
        try:
            import google.auth
            from google.auth.transport.requests import Request as GoogleAuthRequest
            import urllib.request
            import json

            creds, _ = google.auth.default(
                scopes=[
                    "https://www.googleapis.com/auth/userinfo.email",
                    "https://www.googleapis.com/auth/userinfo.profile",
                ]
            )
            creds.refresh(GoogleAuthRequest())
            if not creds.token:
                return False, "No Google OAuth token"

            gpu_name, vram_gb = _detect_gpu_brief()
            payload = json.dumps(
                {
                    "backendUrl": public_url,
                    "gpuName": gpu_name,
                    "vramTotalGb": vram_gb,
                    "driveMounted": os.path.isdir(drive_root),
                }
            ).encode("utf-8")
            req = urllib.request.Request(
                f"{cloud_url.rstrip('/')}/api/cloud/colab/register",
                data=payload,
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {creds.token}",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=10) as resp:
                body = json.loads(resp.read().decode("utf-8"))
                return True, body.get("email", "")
        except Exception as exc:
            return False, str(exc)

    ok, info = _register_once()
    if ok:
        print(f"✅ 已通过 Google 账号 ({info}) 自动配对到 ComfyUI Cloud！", flush=True)
        print(f"👉 直接打开网页即可自动直连（免复制隧道地址）: {cloud_url}", flush=True)
    else:
        print(f"[comfyui-cloud] 未启用自动配对（可手动复制上方隧道地址）: {info}", flush=True)

    def _loop():
        while True:
            time.sleep(45)
            _register_once()

    t = threading.Thread(target=_loop, daemon=True)
    t.start()


def main():
    parser = argparse.ArgumentParser(description="ComfyUI Cloud Fast Launcher for Google Colab")
    parser.add_argument("--drive-root", default=DEFAULT_DRIVE_ROOT)
    parser.add_argument("--comfy-dir", default=DEFAULT_COMFY_DIR)
    parser.add_argument("--port", type=int, default=8188)
    parser.add_argument("--tunnel", action="store_true", help="Also start Cloudflare HTTP/2 public tunnel")
    parser.add_argument("--with-manager", action="store_true", help="Also install ComfyUI-Manager")
    parser.add_argument("--skip-deps", action="store_true")
    parser.add_argument("--install-only", action="store_true")
    args = parser.parse_args()

    start(
        drive_root=args.drive_root,
        comfy_dir=args.comfy_dir,
        port=args.port,
        use_colab_proxy=False,
        use_tunnel=True if not args.install_only else False,
        with_manager=args.with_manager,
        skip_deps=args.skip_deps,
        install_only=args.install_only,
        block=True,
    )


if __name__ == "__main__":
    main()
