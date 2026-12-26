import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_MPD_SETTINGS } from "../settings/settings.ts";
import { settingsEffectsFor } from "./settings-effects.ts";

describe("settings effects", () => {
  it("distinguishes switching backends from editing the MPD connection", () => {
    assert.deepEqual(settingsEffectsFor({ playbackBackend: "web" }), ["applyPlaybackBackend", "refreshWebPreload"]);
    assert.deepEqual(settingsEffectsFor({ mpd: DEFAULT_MPD_SETTINGS }), ["reconnectMpd"]);
  });

  it("reconnects mpv once when several mpv settings change together", () => {
    const patch = {
      mpvCrossfade: "standard", mpvTransitionMode: "crossfade", mpvCrossfadeSeconds: 8,
      mpvLoudness: "dynamic", audioOutputDevice: "default",
    } as const;
    for (const [key, value] of Object.entries(patch)) {
      assert.deepEqual(settingsEffectsFor({ [key]: value }), ["reconnectMpv"], key);
    }
    assert.deepEqual(settingsEffectsFor(patch), ["reconnectMpv"]);
  });

  it("handles disabled toggles and empty source lists", () => {
    const refresh = ["resetUnblock", "installUnblockPageHook", "refreshWebPreload"];
    assert.deepEqual(settingsEffectsFor({ unblockEnabled: false }), refresh);
    assert.deepEqual(settingsEffectsFor({ unblockSources: [] }), refresh);
    assert.deepEqual(settingsEffectsFor({ preloadNext: false }), ["reconnectMpv", "refreshWebPreload"]);
    assert.deepEqual(settingsEffectsFor({ restoreSession: false }), ["clearSession"]);
  });

  it("orders combined effects and refreshes web preload only once", () => {
    assert.deepEqual(settingsEffectsFor({
      unblockEnabled: true, unblockSources: [], playbackBackend: "mpv", mpd: DEFAULT_MPD_SETTINGS,
      restoreSession: false, preloadNext: true, uiScale: 1.25,
    }), [
      "resetUnblock", "installUnblockPageHook", "applyPlaybackBackend", "reconnectMpd",
      "reconnectMpv", "clearSession", "refreshWebPreload", "applyAppearance",
    ]);
  });

  it("leaves playback and saved sessions alone for unrelated settings", () => {
    assert.deepEqual(settingsEffectsFor({}), []);
    assert.deepEqual(settingsEffectsFor({ restoreSession: true, notificationMode: "none", openOnStart: false }), []);
    assert.deepEqual(settingsEffectsFor({ uiScale: 1 }), ["applyAppearance"]);
  });

  it("applies font changes and resets once without restarting playback", () => {
    assert.deepEqual(settingsEffectsFor({ uiFont: "思源黑体" }), ["applyAppearance"]);
    assert.deepEqual(settingsEffectsFor({ lyricsFont: "" }), ["applyAppearance"]);
    assert.deepEqual(settingsEffectsFor({ uiScale: 1.25, uiFont: "", lyricsFont: "Noto Serif CJK SC" }), ["applyAppearance"]);
  });
});
