from http.client import HTTPException
import os
import threading
import time
from urllib.request import Request, urlopen

def download_snapshot(service):
    with service.lock:
        if service.download is None:
            return {"active": False, "received": 0, "total": 0, "filename": "", "path": "", "error": ""}
        return dict(service.download)

def start_download(service, url, filename, directory, declared, meta=None, validate_download_url=None,
                   download_directory=None, recorded_download=None):
    meta = meta if isinstance(meta, dict) else {}
    cover = str(meta.get("cover") or "")
    if cover:
        validate_download_url(cover)
    validate_download_url(url)
    destination = download_directory(directory)
    try:
        os.makedirs(destination, exist_ok=True)
    except OSError as error:
        raise ValueError(f"下载目录不可用: {error}")
    if not os.path.isdir(destination) or not os.access(destination, os.W_OK):
        raise ValueError(f"下载目录不可用: {destination}")
    song_id = meta.get("songId")
    quality = meta.get("quality")
    key = f"{song_id}:{quality}" if isinstance(song_id, int) and song_id > 0 and isinstance(quality, int) else ""
    with service.lock:
        if service.download is not None and service.download.get("active"):
            return None
        job = {"active": True, "received": 0, "total": 0, "filename": "", "path": "", "error": ""}
        job["id"] = str(meta.get("jobId") or "")[:128]
        job["cancelled"] = False
        if key and meta.get("skipDuplicates") is True:
            existing = recorded_download(destination, key)
            if existing:
                job.update(active=False, skipped=True, path=existing, filename=os.path.basename(existing))
                service.download = job
                return job
        service.download = job
        service.last_seen = time.monotonic()
    tags = {key: str(meta.get(key) or "") for key in ("title", "artist", "album")}
    tags["cover"] = cover
    tags["notify"] = str(meta.get("notify") or "system")
    tags["recordKey"] = key
    worker = threading.Thread(target=service.run_download, args=(job, str(url), destination, str(filename or ""), declared, tags), daemon=True)
    worker.start()
    return job

def cancel_download(service, identifier):
    with service.lock:
        job = service.download
        if not job or not job.get("active") or not identifier or identifier != job.get("id"):
            return False
        job["cancelled"] = True
        return True

def run_download(service, job, url, destination, filename, declared, meta=None, audio_headers=None, GLib=None, urlopen_fn=None,
                 download_timeout=None, download_chunk=None, max_download_bytes=None,
                 audio_extension=None, open_unique=None, sanitize_filename=None, tag_audio=None,
                 recorded_download=None):
    meta = meta if isinstance(meta, dict) else {}
    notify_system = str(meta.get("notify") or "system") == "system"
    path = None
    try:
        request = Request(url, headers=audio_headers(url))
        with (urlopen_fn or urlopen)(request, timeout=download_timeout) as response:
            declared_total = int(response.headers.get("Content-Length") or 0)
            if declared_total > max_download_bytes:
                raise ValueError("音频文件超过大小上限")
            chunk = response.read(download_chunk)
            if not chunk:
                raise ValueError("音频响应为空")
            extension = audio_extension(chunk, declared)
            if extension is None:
                raise ValueError("无法识别的音频格式")
            handle, path = open_unique(destination, sanitize_filename(filename, ""), extension)
            received = 0
            with handle:
                while chunk:
                    if job.get("cancelled"):
                        raise InterruptedError("下载已取消")
                    handle.write(chunk)
                    received += len(chunk)
                    if received > max_download_bytes:
                        raise ValueError("音频文件超过大小上限")
                    with service.lock:
                        job["received"] = received
                        job["total"] = max(declared_total, received)
                        service.last_seen = time.monotonic()
                    chunk = response.read(download_chunk)
            if job.get("cancelled"):
                raise InterruptedError("下载已取消")
            if declared_total > 0 and received != declared_total:
                raise ValueError(f"音频下载不完整：预期 {declared_total} 字节，实际收到 {received} 字节")
            with service.lock:
                job["filename"] = os.path.basename(path)
                job["path"] = path
                job["total"] = received
            tag_audio(path, extension, meta.get("title") or "", meta.get("artist") or "", meta.get("album") or "", meta.get("cover") or "")
            if job.get("cancelled"):
                raise InterruptedError("下载已取消")
            if meta.get("recordKey"):
                recorded_download(destination, meta["recordKey"], path)
            if notify_system:
                GLib.idle_add(service.send_notification, "下载完成", f"{os.path.basename(path)} 已保存到 {os.path.dirname(path)}", "folder-download")
    except (OSError, ValueError, HTTPException) as error:
        if path is not None:
            try: os.unlink(path)
            except OSError: pass
        failure = str(error) or error.__class__.__name__
        with service.lock:
            job["error"] = "" if job.get("cancelled") else failure
            job["path"] = ""
        if notify_system and not job.get("cancelled"):
            GLib.idle_add(service.send_notification, "下载失败", failure, "dialog-error")
    finally:
        with service.lock:
            job["active"] = False
            service.last_seen = time.monotonic()
