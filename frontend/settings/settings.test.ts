import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultSettings, notificationModeFor, readSettings, sanitizeSettings, SETTINGS_KEY, uiScaleOr, writeSettings } from "./settings.ts";

describe("settings", () => {
  it("drops garbage and keeps defaults", () => {
    const settings = sanitizeSettings({ openOnStart: "yes", launcher: { left: "12" } });
    assert.equal(settings.openOnStart, false);
    assert.equal(settings.playbackBackend, "web");
    assert.equal(settings.mpvCrossfade, "off");
    assert.equal(settings.mpvTransitionMode, "none");
    assert.equal(settings.preloadNext, false);
    assert.equal(sanitizeSettings({ mpvCrossfade: "standard" }).mpvCrossfade, "standard");
    assert.equal(sanitizeSettings({ mpvCrossfade: "invalid" }).mpvCrossfade, "off");
    assert.equal(settings.uiScale, 1);
    assert.equal(settings.uiFont, "");
    assert.equal(settings.lyricsFont, "");
    assert.equal(settings.keepAliveWhenCollapsed, true);
    assert.equal("launcher" in settings, false);
    assert.equal(settings.downloadDirectory, "");
    assert.equal(settings.downloadQuality, 320);
  });

  it("keeps UI scale within the supported range", () => {
    assert.equal(uiScaleOr(1.25, 1), 1.25);
    assert.equal(uiScaleOr(9, 1), 1.5);
    assert.equal(uiScaleOr(0.1, 1), 0.8);
    assert.equal(uiScaleOr("125%", 1), 1);
  });

  it("saves and resets interface and lyrics fonts independently", () => {
    let raw = '{"uiScale":1.25}';
    const storage = { getItem: () => raw, setItem: (_key: string, value: string) => { raw = value; } };
    const old = readSettings(storage);
    assert.equal(old.uiFont, "");
    assert.equal(old.lyricsFont, "");
    writeSettings(storage, { ...old, uiFont: ' "思源黑体" ', lyricsFont: " Noto Serif CJK SC " });
    assert.equal(readSettings(storage).uiFont, "思源黑体");
    assert.equal(readSettings(storage).lyricsFont, "Noto Serif CJK SC");
    writeSettings(storage, { ...readSettings(storage), uiFont: "" });
    assert.equal(readSettings(storage).uiFont, "");
    assert.equal(readSettings(storage).lyricsFont, "Noto Serif CJK SC");
    assert.equal(readSettings(storage).uiScale, 1.25);
    assert.equal(sanitizeSettings({ uiFont: 123 }).uiFont, "");
    assert.equal(sanitizeSettings({ lyricsFont: "a; color: red" }).lyricsFont, "");
  });

  it("preserves existing automatic transitions and accepts the new crossfade mode", () => {
    const legacy = sanitizeSettings({ playbackBackend: "mpv", mpvCrossfade: "standard" });
    assert.equal(legacy.mpvTransitionMode, "auto");
    assert.equal(legacy.mpvCrossfade, "standard");
    assert.equal(sanitizeSettings({ mpvTransitionMode: "crossfade" }).mpvTransitionMode, "crossfade");
    for (const mpvTransitionMode of [undefined, null, "invalid", true, 1, "none"]) {
      assert.equal(sanitizeSettings({ mpvTransitionMode }).mpvTransitionMode, "none");
    }
    assert.equal(sanitizeSettings({ mpvTransitionMode: "auto" }).mpvCrossfade, "standard");
    assert.equal(sanitizeSettings({ mpvTransitionMode: "auto", mpvCrossfade: "off" }).mpvTransitionMode, "none");
    assert.equal(sanitizeSettings({ mpvTransitionMode: "none", mpvCrossfade: "eager" }).mpvTransitionMode, "none");
  });

  it("bounds fade duration to 1–12 seconds and keeps preloading independent of transitions", () => {
    assert.equal(sanitizeSettings({ mpvCrossfadeSeconds: 0 }).mpvCrossfadeSeconds, 1);
    assert.equal(sanitizeSettings({ mpvCrossfadeSeconds: 99 }).mpvCrossfadeSeconds, 12);
    assert.equal(sanitizeSettings({ mpvCrossfadeSeconds: 8.6 }).mpvCrossfadeSeconds, 9);
    for (const value of ["12", null, NaN, Infinity]) {
      assert.equal(sanitizeSettings({ mpvCrossfadeSeconds: value }).mpvCrossfadeSeconds, 4);
    }
    const settings = sanitizeSettings({ playbackBackend: "web", mpvTransitionMode: "none", preloadNext: true });
    assert.equal(settings.preloadNext, true);
    assert.equal(settings.mpvTransitionMode, "none");
    assert.equal(sanitizeSettings({ preloadNext: "true" }).preloadNext, false);
  });

  it("supports MPD TCP, password and Unix socket settings without sharing mutable defaults", () => {
    const settings = sanitizeSettings({ playbackBackend: "mpd", mpd: { host: " music.local ", port: 6601, password: " secret ", socket: " ~/mpd/socket " } });
    assert.equal(settings.playbackBackend, "mpd");
    assert.deepEqual(settings.mpd, { host: "music.local", port: 6601, password: " secret ", socket: "~/mpd/socket" });
    settings.mpd.host = "changed";
    assert.equal(sanitizeSettings({}).mpd.host, "127.0.0.1");
    for (const port of [-1, 0, 65536, 6600.1, "6600", NaN]) {
      assert.equal(sanitizeSettings({ mpd: { port } }).mpd.port, 6600);
    }
    assert.equal(sanitizeSettings({ mpd: { password: "a\nclear\x00" } }).mpd.password, "aclear");
  });

  it("defaults to disabled and filters duplicate or unsupported unblock sources in order", () => {
    assert.equal(sanitizeSettings({}).unblockEnabled, false);
    assert.equal(sanitizeSettings({ unblockEnabled: "true" }).unblockEnabled, false);
    assert.equal(sanitizeSettings({ unblockEnabled: true }).unblockEnabled, true);
    assert.deepEqual(sanitizeSettings({ unblockSources: ["bilivideo", "qq", "kuwo", "bilivideo", null] }).unblockSources, ["bilivideo", "kuwo"]);
    for (const unblockSources of [[], null, "kuwo", ["unsupported"]]) {
      assert.deepEqual(sanitizeSettings({ unblockSources }).unblockSources, ["kuwo", "kugou", "bilivideo"]);
    }
    const settings = sanitizeSettings({});
    settings.unblockSources.push("bodian");
    assert.deepEqual(sanitizeSettings({}).unblockSources, ["kuwo", "kugou", "bilivideo"]);
  });

  it("keeps a download directory and quality but rejects unsupported levels", () => {
    assert.equal(sanitizeSettings({ downloadDirectory: "  /home/me/音乐  " }).downloadDirectory, "/home/me/音乐");
    assert.equal(sanitizeSettings({ downloadDirectory: 12 }).downloadDirectory, "");
    for (const quality of [999, 1999, 5999]) assert.equal(sanitizeSettings({ downloadQuality: quality }).downloadQuality, quality);
    for (const quality of ["320", 0, 300, 320.5, NaN, null]) assert.equal(sanitizeSettings({ downloadQuality: quality }).downloadQuality, 320);
  });

  it("migrates legacy track notifications and preserves independent download preferences", () => {
    for (const notificationMode of ["system", "steam", "none"]) {
      const settings = sanitizeSettings({ notificationMode, downloadNotificationMode: notificationMode === "none" ? "steam" : "none" });
      assert.equal(settings.notificationMode, notificationMode);
      assert.equal(settings.trackNotificationMode, notificationMode);
      assert.equal(settings.downloadNotificationMode, notificationMode === "none" ? "steam" : "none");
    }
  });

  it("falls back to a valid legacy download notification preference or the default", () => {
    assert.equal(sanitizeSettings({ downloadNotificationMode: "none" }).notificationMode, "none");
    assert.equal(sanitizeSettings({ notificationMode: "invalid", downloadNotificationMode: "steam" }).notificationMode, "steam");
    assert.equal(sanitizeSettings({ notificationMode: "invalid", downloadNotificationMode: "invalid" }).notificationMode, "system");
  });

  it("defaults to unified notifications and preserves existing behavior when migrating", () => {
    assert.equal(sanitizeSettings({}).notificationSettingsMode, "unified");
    const legacy = sanitizeSettings({ notificationMode: "none" });
    assert.equal(legacy.notificationSettingsMode, "unified");
    assert.equal(notificationModeFor(legacy, "track"), "none");
    assert.equal(notificationModeFor(legacy, "download"), "none");
    // 上一版的统一字段可能仍是默认值，应迁移实际生效的两个渠道。
    const same = sanitizeSettings({ notificationMode: "system", trackNotificationMode: "steam", downloadNotificationMode: "steam" });
    assert.equal(same.notificationSettingsMode, "unified");
    assert.equal(notificationModeFor(same, "track"), "steam");
    assert.equal(notificationModeFor(same, "download"), "steam");
    const different = sanitizeSettings({ trackNotificationMode: "steam", downloadNotificationMode: "none" });
    assert.equal(different.notificationSettingsMode, "independent");
    assert.equal(notificationModeFor(different, "track"), "steam");
    assert.equal(notificationModeFor(different, "download"), "none");
  });

  it("uses the shared channel in unified mode without overwriting independent preferences", () => {
    const independent = sanitizeSettings({ notificationSettingsMode: "independent", notificationMode: "system", trackNotificationMode: "steam", downloadNotificationMode: "none" });
    for (const notificationMode of ["system", "steam", "none"] as const) {
      const unified = sanitizeSettings({ ...independent, notificationSettingsMode: "unified", notificationMode });
      assert.equal(notificationModeFor(unified, "track"), notificationMode);
      assert.equal(notificationModeFor(unified, "download"), notificationMode);
      const restored = sanitizeSettings(JSON.parse(JSON.stringify({ ...unified, notificationSettingsMode: "independent" })));
      assert.equal(notificationModeFor(restored, "track"), "steam");
      assert.equal(notificationModeFor(restored, "download"), "none");
    }
  });

  it("keeps an explicit mode when the two channels happen to match", () => {
    for (const notificationSettingsMode of ["unified", "independent"] as const) {
      const settings = sanitizeSettings({ notificationSettingsMode, notificationMode: "none", trackNotificationMode: "steam", downloadNotificationMode: "steam" });
      const roundTrip = sanitizeSettings(JSON.parse(JSON.stringify(settings)));
      assert.equal(roundTrip.notificationSettingsMode, notificationSettingsMode);
      assert.equal(notificationModeFor(roundTrip, "download"), notificationSettingsMode === "unified" ? "none" : "steam");
    }
  });

  it("round-trips through a storage stub", () => {
    const saved = new Map<string, string>();
    const storage = {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => {
        saved.set(key, value);
      },
    };
    writeSettings(storage, {
      ...defaultSettings,
      openOnStart: true,
      playbackBackend: "mpv",
      mpvCrossfade: "eager",
      mpvTransitionMode: "crossfade",
      mpvCrossfadeSeconds: 12,
      preloadNext: true,
      keepAliveWhenCollapsed: false,
      disableBackgroundThrottling: true,
      downloadDirectory: "~/Music/网易云音乐",
      downloadQuality: 999,
    });
    assert.equal(saved.has(SETTINGS_KEY), true);
    assert.equal("launcher" in readSettings(storage), false);
    assert.equal(readSettings(storage).keepAliveWhenCollapsed, false);
    assert.equal(readSettings(storage).playbackBackend, "mpv");
    assert.equal(readSettings(storage).mpvCrossfade, "eager");
    assert.equal(readSettings(storage).mpvTransitionMode, "crossfade");
    assert.equal(readSettings(storage).mpvCrossfadeSeconds, 12);
    assert.equal(readSettings(storage).preloadNext, true);
    assert.equal(readSettings(storage).downloadDirectory, "~/Music/网易云音乐");
    assert.equal(readSettings(storage).downloadQuality, 999);
  });

  it("sanitizes new audio, recovery, download and sleep options and preserves independent notifications", () => {
    const settings = sanitizeSettings({ mpvLoudness: "dynamic", audioOutputDevice: " bad\noutput ", restoreSession: false,
      resumeOnRestore: true, skipDuplicateDownloads: false, sleepFadeSeconds: 99, trackNotificationMode: "steam", downloadNotificationMode: "none", trackNotifyOnlyCollapsed: true });
    assert.equal(settings.mpvLoudness, "dynamic"); assert.equal(settings.audioOutputDevice, "badoutput");
    assert.equal(settings.restoreSession, false); assert.equal(settings.resumeOnRestore, true); assert.equal(settings.skipDuplicateDownloads, false);
    assert.equal(settings.sleepFadeSeconds, 30); assert.equal(settings.trackNotifyOnlyCollapsed, true);
    const reread = sanitizeSettings(JSON.parse(JSON.stringify(settings)));
    assert.equal(reread.trackNotificationMode, "steam"); assert.equal(reread.downloadNotificationMode, "none");
    assert.equal(sanitizeSettings({ mpvLoudness: "bad", sleepFadeSeconds: NaN }).mpvLoudness, "off");
    assert.equal(sanitizeSettings({ sleepFadeSeconds: -2 }).sleepFadeSeconds, 0);
  });

});
