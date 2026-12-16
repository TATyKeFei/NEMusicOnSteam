import type { TrackState } from "../mpris/mpris.ts";

export type ExternalAudioPayload = Partial<TrackState> & {
  audioDevices?: { name: string; description: string }[];
  audioDeviceStatus?: string;
  pcm?: boolean;
  streamId?: string;
  handoffId?: string;
  handoffFrom?: string;
  queuedTrackId?: string;
  playbackError?: string;
  error?: string;
};

export function emptyExternalAudioState(): TrackState {
  return {
    active: false,
    playbackStatus: "Stopped",
    title: "",
    artist: "",
    lyrics: "",
    album: "",
    artUrl: "",
    trackId: "",
    duration: 0,
    position: 0,
    canSeek: false,
    canGoNext: false,
    canGoPrevious: false,
    volume: 1,
    loopStatus: "None",
    shuffle: false,
    rate: 1,
  };
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function normalizeExternalAudioState(payload: ExternalAudioPayload, web: TrackState | null): TrackState {
  const status = payload.playbackStatus === "Playing" || payload.playbackStatus === "Paused" || payload.playbackStatus === "Stopped"
    ? payload.playbackStatus
    : "Stopped";
  return {
    ...emptyExternalAudioState(),
    active: payload.active === true,
    playbackStatus: status,
    title: String(payload.title ?? web?.title ?? ""),
    artist: String(payload.artist ?? web?.artist ?? ""),
    lyrics: "",
    album: String(payload.album ?? web?.album ?? ""),
    artUrl: String(payload.artUrl ?? web?.artUrl ?? ""),
    trackId: String(payload.trackId ?? web?.trackId ?? ""),
    duration: Math.max(0, numberOr(payload.duration, 0)),
    position: Math.max(0, numberOr(payload.position, 0)),
    canSeek: payload.canSeek === true,
    canGoNext: web?.canGoNext === true,
    canGoPrevious: web?.canGoPrevious === true,
    volume: payload.volume === null ? null : Math.max(0, Math.min(1, numberOr(payload.volume, 1))),
    loopStatus: payload.loopStatus === "Track" || payload.loopStatus === "Playlist" ? payload.loopStatus : "None",
    shuffle: payload.shuffle === true,
    rate: Math.max(0.1, Math.min(4, numberOr(payload.rate, 1))),
  };
}
