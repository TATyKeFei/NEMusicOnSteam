import { listenPlaybackState, tryEvaluateInPlayer } from "../player/player-target.ts";
import { SNAPSHOT_SCRIPT } from "../player/player-access.ts";
import { downloadScript, type DownloadTrack } from "../download/download-player.ts";
import { CROSSFADE_QUEUE_SCRIPT, crossfadeAdoptScript, crossfadeClockScript, type CrossfadeCandidate } from "./crossfade-player.ts";
import type { TrackState } from "../mpris/mpris.ts";

// Steam 和网页的入口集中在这里。播放协调器和测试都通过同一组操作驱动播放器。
export const audioRuntime = {
  isLinux: () => /Linux/i.test(navigator.platform),
  setInterval: (callback: () => void, ms: number) => window.setInterval(callback, ms),
  clearInterval: (timer: number) => window.clearInterval(timer),
  fetch: (url: string, init: RequestInit) => fetch(url, init),
  evaluate: tryEvaluateInPlayer,
  listen: listenPlaybackState,
  snapshot: (fresh = false) => tryEvaluateInPlayer(SNAPSHOT_SCRIPT, { awaitPromise: true, fresh }) as Promise<TrackState | null>,
  queue: () => tryEvaluateInPlayer(CROSSFADE_QUEUE_SCRIPT) as Promise<CrossfadeCandidate | null>,
  download: (quality: number) => tryEvaluateInPlayer(downloadScript(quality), { awaitPromise: true }) as Promise<DownloadTrack | null>,
  adopt: (from: string, to: string) => tryEvaluateInPlayer(crossfadeAdoptScript(from, to)),
  clock: (id: string, position: number, playing: boolean) =>
    tryEvaluateInPlayer(crossfadeClockScript(id, position, playing), { awaitPromise: true }),
};

export type AudioRuntime = typeof audioRuntime;
