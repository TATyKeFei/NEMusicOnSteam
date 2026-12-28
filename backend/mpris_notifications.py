import hashlib
import html
import os
import sys
import threading
from http.client import HTTPException
from urllib.request import Request, urlopen

def notify_track(service, title, artist, art_url="", cover_extension=None, GLib=None):
    service.notification_serial += 1
    serial = service.notification_serial
    if art_url in service.cover_files:
        service.cover_files[art_url] = service.cover_files.pop(art_url)
        return service.send_notification(title, artist, service.cover_files[art_url])
    if art_url.startswith(("https://", "http://")):
        threading.Thread(target=service.load_notification_cover, args=(serial, title, artist, art_url), daemon=True).start()
        return False
    return service.send_notification(title, artist)

def load_notification_cover(service, serial, title, artist, art_url, cover_extension=None, GLib=None, urlopen_fn=None):
    data = None
    try:
        request = Request(art_url, headers={"User-Agent": "NEMusicOnSteam", "Referer": "https://music.163.com/"})
        with (urlopen_fn or urlopen)(request, timeout=3) as response:
            limit = 4 * 1024 * 1024
            content = response.read(limit + 1)
            if len(content) <= limit and cover_extension(content):
                data = content
            else:
                print(f"[NEMusic] Notification cover rejected: type={response.headers.get_content_type()}, bytes={len(content)}", file=sys.stderr, flush=True)
    except (OSError, ValueError, HTTPException) as error:
        print(f"[NEMusic] Notification cover unavailable: {error}", file=sys.stderr, flush=True)
    GLib.idle_add(service.finish_notification_cover, serial, title, artist, art_url, data)

def finish_notification_cover(service, serial, title, artist, art_url, data, cover_extension=None, GLib=None):
    if serial != service.notification_serial:
        return False
    icon = "audio-x-generic"
    extension = cover_extension(data) if data else None
    if extension:
        try:
            path = os.path.join(service.cover_directory.name, hashlib.sha256(art_url.encode()).hexdigest() + extension)
            with open(path, "wb") as cover_file:
                cover_file.write(data)
            service.cover_files[art_url] = path
            while len(service.cover_files) > 8:
                oldest = next(iter(service.cover_files))
                os.unlink(service.cover_files.pop(oldest))
            icon = path
        except OSError as error:
            print(f"[NEMusic] Notification cover cache failed: {error}", file=sys.stderr, flush=True)
    return service.send_notification(title, artist, icon)

def send_notification(service, title, artist, icon="audio-x-generic", GLib=None, GdkPixbuf=None, Gio=None):
    try:
        hints = {"suppress-sound": GLib.Variant("b", True)}
        if os.path.isabs(icon):
            hints["image-path"] = GLib.Variant("s", icon)
            if GdkPixbuf is not None:
                try:
                    image = GdkPixbuf.Pixbuf.new_from_file_at_scale(icon, 256, 256, True)
                    hints["image-data"] = GLib.Variant("(iiibiiay)", (
                        image.get_width(), image.get_height(), image.get_rowstride(),
                        image.get_has_alpha(), image.get_bits_per_sample(), image.get_n_channels(),
                        image.get_pixels(),
                    ))
                except (GLib.Error, OSError, ValueError) as error:
                    print(f"[NEMusic] Notification cover decode failed: {error}", file=sys.stderr, flush=True)
        service.connection.call(
            "org.freedesktop.Notifications", "/org/freedesktop/Notifications",
            "org.freedesktop.Notifications", "Notify",
            GLib.Variant("(susssasa{sv}i)", (
                "网易云音乐 (Steam)", 0, icon, title, html.escape(artist), [], hints, 5000,
            )), GLib.VariantType.new("(u)"), Gio.DBusCallFlags.NONE, 5000, None,
            service.on_notification_sent, None,
        )
    except GLib.Error as error:
        print(f"[NEMusic] Notification failed: {error}", file=sys.stderr, flush=True)
    return False

def on_notification_sent(service, connection, result, _user_data, GLib=None):
    try:
        connection.call_finish(result)
    except GLib.Error as error:
        print(f"[NEMusic] Notification failed: {error}", file=sys.stderr, flush=True)
