#!/usr/bin/env python3
"""DeTool self-hosted server.

Serves the dashboard (the files in ./src) AND provides a yt-dlp download API
that the built-in "YouTube Downloader" tool talks to. Because the page and the
API share one origin, tools call the API with relative URLs — no CORS, no
browser-extension permissions.

Run:
    pip install -r requirements.txt        # flask + yt-dlp
    # install ffmpeg too (needed to merge video+audio and to make mp3)
    python server.py                       # -> http://0.0.0.0:8080
Then set Brave's start/home page to  http://<this-machine-ip>:8080
"""
import glob
import mimetypes
import os
import platform
import re
import subprocess
import threading
import uuid

from flask import Flask, request, jsonify, send_from_directory, abort

# Windows' registry sometimes maps .js to text/plain, which makes browsers
# refuse to execute ES modules. Force correct types for everything we serve.
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("image/svg+xml", ".svg")
mimetypes.add_type("application/json", ".json")
mimetypes.add_type("image/png", ".png")

try:
    import yt_dlp
except ImportError:  # keep the dashboard usable even before yt-dlp is installed
    yt_dlp = None

BASE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(BASE, "src")        # the dashboard (newtab.html, app.js, ...)
DL = os.path.join(BASE, "downloads")   # finished media, served under /files
os.makedirs(DL, exist_ok=True)

app = Flask(__name__, static_folder=None)

jobs = {}
lock = threading.Lock()


def set_job(jid, **kw):
    with lock:
        jobs.setdefault(jid, {}).update(kw)


def get_job(jid):
    with lock:
        return dict(jobs.get(jid) or {})


# ----------------------------- yt-dlp -----------------------------

def _progress_hook(jid):
    def hook(d):
        if d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            done = d.get("downloaded_bytes") or 0
            pct = (done / total * 100) if total else 0
            info = d.get("info_dict") or {}
            set_job(jid, status="downloading", progress=round(pct, 1), title=info.get("title"))
        elif d.get("status") == "finished":
            # download done; postprocessing (merge / mp3) may still run
            set_job(jid, status="processing", progress=100)
    return hook


def _format_opts(fmt, quality):
    if fmt == "audio":
        return {
            "format": "bestaudio/best",
            "postprocessors": [
                {"key": "FFmpegExtractAudio", "preferredcodec": "mp3", "preferredquality": "192"}
            ],
        }
    if quality in ("1080", "720", "480"):
        h = int(quality)
        return {"format": f"bv*[height<={h}]+ba/b[height<={h}]", "merge_output_format": "mp4"}
    return {"format": "bv*+ba/b", "merge_output_format": "mp4"}


def _run_job(jid, url, fmt, quality):
    if yt_dlp is None:
        set_job(jid, status="error", error="yt-dlp is not installed on the server (pip install yt-dlp).")
        return
    outdir = os.path.join(DL, jid)
    os.makedirs(outdir, exist_ok=True)
    opts = {
        "outtmpl": os.path.join(outdir, "%(title).180s.%(ext)s"),
        "noplaylist": True,
        "restrictfilenames": True,   # keep filenames URL-safe
        "quiet": True,
        "no_warnings": True,
        "progress_hooks": [_progress_hook(jid)],
    }
    opts.update(_format_opts(fmt, quality))
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
        title = info.get("title") if isinstance(info, dict) else None
        files = [f for f in glob.glob(os.path.join(outdir, "*")) if os.path.isfile(f)]
        if not files:
            set_job(jid, status="error", error="No output file was produced.")
            return
        files.sort(key=os.path.getmtime, reverse=True)
        name = os.path.basename(files[0])
        set_job(jid, status="finished", progress=100, title=title,
                filename=name, file=f"/files/{jid}/{name}")
    except Exception as e:  # surface yt-dlp errors to the UI
        set_job(jid, status="error", error=str(e)[:400])


# ----------------------------- ping -----------------------------

# letters, digits, dots, hyphens, colons (IPv6) — nothing that could be a shell
# metachar or an option flag. Used to gate the host before it touches subprocess.
_HOST_RE = re.compile(r"^[A-Za-z0-9.\-:]{1,255}$")


def do_ping(host):
    host = (host or "").strip()
    if not host or host.startswith("-") or not _HOST_RE.match(host):
        return {"alive": False, "error": "invalid host"}
    system = platform.system().lower()
    if system == "windows":
        cmd = ["ping", "-n", "1", "-w", "1000", host]
    elif system == "darwin":
        cmd = ["ping", "-c", "1", "-t", "2", host]
    else:
        cmd = ["ping", "-c", "1", "-W", "1", host]
    try:
        # list args + no shell => the host is a single, un-interpreted argument
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=5)
    except Exception as e:
        return {"alive": False, "error": str(e)[:120]}

    out = (proc.stdout or "") + (proc.stderr or "")
    if system == "windows":
        # Windows exit codes are unreliable; a real reply always carries "TTL=".
        alive = bool(re.search(r"TTL=\d+", out, re.IGNORECASE))
    else:
        alive = proc.returncode == 0

    latency = None
    m = re.search(r"time[=<]\s*([\d.]+)\s*ms", out, re.IGNORECASE)
    if m:
        try:
            latency = round(float(m.group(1)))
        except ValueError:
            latency = None
    return {"alive": alive, "latency": latency}


# ----------------------------- API -----------------------------

@app.get("/api/ping")
def api_ping():
    host = request.args.get("ip") or request.args.get("host") or ""
    return jsonify(do_ping(host))


@app.post("/api/ytdl/download")
def ytdl_start():
    data = request.get_json(silent=True) or {}
    url = (data.get("url") or "").strip()
    if not url:
        return jsonify(error="A url is required"), 400
    fmt = data.get("format", "video")
    quality = data.get("quality", "best")
    jid = uuid.uuid4().hex
    set_job(jid, status="pending", progress=0, url=url)
    threading.Thread(target=_run_job, args=(jid, url, fmt, quality), daemon=True).start()
    return jsonify(id=jid, status="pending")


@app.get("/api/ytdl/status")
def ytdl_status():
    j = get_job(request.args.get("id", ""))
    if not j:
        return jsonify(error="Job not found"), 404
    return jsonify(j)


@app.get("/files/<jid>/<path:name>")
def serve_file(jid, name):
    return send_from_directory(os.path.join(DL, jid), name, as_attachment=True)


# ----------------------------- static app -----------------------------

@app.get("/")
def index():
    return send_from_directory(WEB, "newtab.html")


@app.get("/<path:p>")
def static_files(p):
    full = os.path.join(WEB, p)
    if os.path.isfile(full):
        return send_from_directory(WEB, p)
    asset = os.path.join(BASE, p)  # also expose ./assets/*
    if os.path.isfile(asset) and os.path.commonpath([BASE, os.path.abspath(asset)]) == BASE:
        return send_from_directory(BASE, p)
    abort(404)


@app.after_request
def relax_cors(resp):
    # Harmless on a personal LAN box; lets you open the page from another origin too.
    resp.headers["Access-Control-Allow-Origin"] = "*"
    resp.headers["Access-Control-Allow-Headers"] = "Content-Type"
    resp.headers["Access-Control-Allow-Methods"] = "GET,POST,OPTIONS"
    return resp


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8080"))
    print(f"DeTool serving on http://0.0.0.0:{port}  (set this as Brave's start page)")
    app.run(host="0.0.0.0", port=port, threaded=True)
