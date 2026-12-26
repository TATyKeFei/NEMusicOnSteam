import type { PlayerSettings } from "../settings/settings.ts";

type SettingsEffect = "resetUnblock" | "installUnblockPageHook" | "applyPlaybackBackend"
  | "reconnectMpd" | "reconnectMpv" | "clearSession" | "refreshWebPreload" | "applyAppearance";

export function settingsEffectsFor(patch: Partial<PlayerSettings>): SettingsEffect[] {
  const effects: SettingsEffect[] = [];
  const unblockChanged = patch.unblockEnabled != null || patch.unblockSources != null;
  if (unblockChanged) effects.push("resetUnblock", "installUnblockPageHook");
  if (patch.playbackBackend != null) effects.push("applyPlaybackBackend");
  if (patch.mpd != null) effects.push("reconnectMpd");
  if (patch.mpvCrossfade != null || patch.mpvTransitionMode != null || patch.mpvCrossfadeSeconds != null
    || patch.preloadNext != null || patch.mpvLoudness != null || patch.audioOutputDevice != null) {
    effects.push("reconnectMpv");
  }
  if (patch.restoreSession === false) effects.push("clearSession");
  if (patch.preloadNext != null || patch.playbackBackend != null || unblockChanged) effects.push("refreshWebPreload");
  if (patch.uiScale != null || patch.uiFont != null || patch.lyricsFont != null) effects.push("applyAppearance");
  return effects;
}
