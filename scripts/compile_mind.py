"""Compile a target image into a MindAR .mind file via headless Chrome/Edge."""

from __future__ import annotations

import argparse
import http.server
import mimetypes
import socketserver
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

COMPILER_HTML = """<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><title>MindAR Compiler</title></head>
<body>
<script type="module">
  import { Compiler } from 'https://cdn.jsdelivr.net/npm/mind-ar@1.2.5/dist/mindar-image.prod.js';

  window.addEventListener('error', (e) => {
    fetch('/error', { method: 'POST', body: 'window.onerror: ' + (e.message || e) }).catch(() => {});
  });
  window.addEventListener('unhandledrejection', (e) => {
    fetch('/error', { method: 'POST', body: 'unhandledrejection: ' + (e.reason && e.reason.stack ? e.reason.stack : e.reason) }).catch(() => {});
  });

  function log(msg) {
    fetch('/log', { method: 'POST', body: msg }).catch(() => {});
  }

  async function run() {
    try {
      log('loading image');
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Failed to load /target'));
        el.src = '/target';
      });
      log('starting compiler: ' + img.naturalWidth + 'x' + img.naturalHeight);
      const compiler = new Compiler();
      let lastPct = -10;
      await compiler.compileImageTargets([img], (p) => {
        if (p - lastPct >= 10 || p >= 99) {
          lastPct = p;
          log('progress: ' + p.toFixed(1) + '%');
        }
      });
      log('exporting data');
      const buffer = await compiler.exportData();
      log('uploading ' + buffer.byteLength + ' bytes');
      const resp = await fetch('/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: buffer,
      });
      if (!resp.ok) throw new Error('Upload failed: ' + resp.status);
    } catch (err) {
      await fetch('/error', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: String(err && err.stack ? err.stack : err),
      }).catch(() => {});
    }
  }
  run();
</script>
</body>
</html>
"""


def find_browser(prefer: str = "auto") -> Path:
    chrome_paths = [
        Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
        Path(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
    ]
    edge_paths = [
        Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
        Path(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
    ]
    candidates = edge_paths + chrome_paths if prefer == "edge" else chrome_paths + edge_paths
    for path in candidates:
        if path.exists():
            return path
    raise FileNotFoundError("Neither Chrome nor Edge executable was found")


def compile_mind(
    image_path: Path,
    output_path: Path,
    timeout_sec: int = 90,
    prefer_browser: str = "auto",
) -> None:
    if not image_path.exists():
        raise FileNotFoundError(f"Image not found: {image_path}")

    img_bytes = image_path.read_bytes()
    content_type, _ = mimetypes.guess_type(str(image_path))
    if not content_type or not content_type.startswith("image/"):
        ext = image_path.suffix.lower()
        content_type = {
            ".png": "image/png",
            ".webp": "image/webp",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
        }.get(ext, "image/jpeg")
    done_event = threading.Event()
    result: dict[str, bytes | str | None] = {"data": None, "error": None}

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def do_GET(self):
            if self.path == "/compile.html":
                body = COMPILER_HTML.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif self.path in ("/target", "/card.jpg"):
                self.send_response(200)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(img_bytes)))
                self.end_headers()
                self.wfile.write(img_bytes)
            else:
                self.send_response(404)
                self.end_headers()

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            payload = self.rfile.read(length)
            if self.path == "/upload":
                result["data"] = payload
                self.send_response(200)
                self.end_headers()
                done_event.set()
            elif self.path == "/log":
                print("  [browser]", payload.decode("utf-8", errors="replace"), flush=True)
                self.send_response(200)
                self.end_headers()
            elif self.path == "/error":
                result["error"] = payload.decode("utf-8", errors="replace")
                self.send_response(200)
                self.end_headers()
                done_event.set()
            else:
                self.send_response(404)
                self.end_headers()

    httpd = socketserver.TCPServer(("127.0.0.1", 0), Handler)
    port = httpd.server_address[1]
    server_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    server_thread.start()

    browser = find_browser(prefer_browser)
    print(f"Using browser: {browser}", flush=True)
    print(f"Compiling {image_path} -> {output_path} ...", flush=True)

    with tempfile.TemporaryDirectory() as user_data_dir:
        proc = subprocess.Popen(
            [
                str(browser),
                "--headless=new",
                "--enable-webgl",
                "--use-gl=angle",
                "--use-angle=swiftshader",
                "--enable-unsafe-swiftshader",
                "--no-sandbox",
                f"--user-data-dir={user_data_dir}",
                f"http://127.0.0.1:{port}/compile.html",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            finished = done_event.wait(timeout=timeout_sec)
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
            httpd.shutdown()
            httpd.server_close()

    if not finished:
        raise TimeoutError(f"MindAR compilation timed out after {timeout_sec}s")
    if result["error"]:
        raise RuntimeError(f"MindAR compilation failed in browser:\n{result['error']}")

    data = result["data"]
    if not isinstance(data, (bytes, bytearray)) or len(data) < 1000:
        raise RuntimeError(f"Invalid .mind output size: {len(data) if data else 0}")

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_bytes(data)
    print(f"Wrote {output_path} ({len(data):,} bytes)")


def main() -> None:
    parser = argparse.ArgumentParser(description="Compile image target to MindAR .mind file")
    parser.add_argument("image_path", type=Path)
    parser.add_argument("output_mind", type=Path)
    parser.add_argument("--timeout", type=int, default=90)
    parser.add_argument("--browser", choices=("auto", "chrome", "edge"), default="auto")
    args = parser.parse_args()
    try:
        compile_mind(
            args.image_path,
            args.output_mind,
            timeout_sec=args.timeout,
            prefer_browser=args.browser,
        )
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
