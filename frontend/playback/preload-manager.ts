import type { TrackState } from "../mpris/mpris.ts";
import type { DownloadTrack } from "../download/download-player.ts";
import type { AudioRuntime } from "./audio-runtime.ts";
import type { ExternalAudioOptions } from "./external-audio.ts";
import type { ExternalAudioPayload } from "./external-audio-state.ts";

type PreloadDependencies = Pick<AudioRuntime, "queue" | "snapshot"> & {
  options: ExternalAudioOptions;
  isCurrent: (generation: number) => boolean;
  request: (path: string, generation: number, body: unknown) => Promise<Response>;
  resolveLocal: (songId: string, generation: number) => Promise<DownloadTrack | null>;
  localPayload: (track: DownloadTrack) => Record<string, unknown>;
  reload: (web: TrackState, autoplay: boolean, generation: number) => Promise<void>;
};

// epoch 作废本地异步任务，revision 让后端也能拒绝延迟到达的旧请求。
export class PreloadManager {
  private readonly deps: PreloadDependencies;
  private status = "等待播放";
  private preloadEpoch = 0;
  private preloadKey = "";
  private preloadDirty = false;
  private preloadRequest: AbortController | null = null;
  private prepareRevision = 0;
  private queuedAlternate = false;

  constructor(deps: PreloadDependencies) {
    this.deps = deps;
  }

  get description(): string { return this.status; }
  get alternate(): boolean { return this.queuedAlternate; }

  observe(payload: ExternalAudioPayload): void {
    if (payload.queuedTrackId) this.status = "下一首已送入解码缓冲";
    if (payload.error) this.status = "预载失败：" + payload.error;
  }

  clear(): void {
    this.preloadEpoch++;
    this.preloadRequest?.abort();
    this.preloadRequest = null;
    this.preloadKey = "";
    this.preloadDirty = true;
  }

  async update(state: TrackState, generation: number, streamId: string): Promise<void> {
    if (this.deps.options.stopAfterTrack?.()) { this.status = "播完当前歌曲后停止，未预载下一首"; return; }
    const initialEpoch = this.preloadEpoch;
    const candidate = await this.deps.queue();
    if (!this.deps.isCurrent(generation) || initialEpoch !== this.preloadEpoch) return;
    if (candidate && !candidate.eligible) {
      this.status = "当前播放模式不支持预载";
      const web = await this.deps.snapshot();
      if (this.deps.isCurrent(generation) && initialEpoch === this.preloadEpoch && web?.trackId === state.trackId) {
        await this.deps.reload({ ...web, position: state.position }, state.playbackStatus === "Playing", generation);
      }
      return;
    }
    const ahead = Math.max(45, (this.deps.options.crossfadeSeconds?.() ?? 0) * state.rate + 10);
    const song = candidate?.eligible && candidate.from === state.trackId && state.duration > 0
      && state.duration - state.position <= ahead && !state.shuffle && state.loopStatus !== "Track" ? candidate.song : null;
    const key = song ? `${streamId}:${state.trackId}:${song.id}` : "";
    if (key === this.preloadKey && !this.preloadDirty) return;
    this.clear();
    this.preloadKey = key;
    const epoch = this.preloadEpoch;
    const revision = ++this.prepareRevision;
    const cancelled = await this.deps.request("/prepare", generation, { fromTrackId: state.trackId, revision, streamId });
    if (!this.deps.isCurrent(generation) || epoch !== this.preloadEpoch) return;
    if (!cancelled.ok) throw new Error("无法更新歌曲衔接队列");
    const result = await cancelled.json() as { accepted?: boolean; streamId?: string };
    if (!this.deps.isCurrent(generation) || epoch !== this.preloadEpoch) return;
    if (!result.accepted) return;
    streamId = result.streamId || streamId;
    this.preloadKey = song ? `${streamId}:${state.trackId}:${song.id}` : "";
    this.preloadDirty = false;
    const resolveNext = this.deps.options.resolveNextTrack;
    if (!song || !resolveNext) {
      this.status = candidate?.song && candidate.from === state.trackId && state.duration - state.position > ahead
        ? `等待歌曲剩余 ${Math.round(ahead)} 秒时预载` : "没有可预载的下一首";
      return;
    }
    this.status = `正在准备下一首：${song.name}`;
    const controller = new AbortController();
    this.preloadRequest = controller;
    void (async () => {
      const local = await this.deps.resolveLocal(String(song.id), generation);
      if (controller.signal.aborted) return;
      const track = local ?? await resolveNext(this.deps.options.quality(), song, controller.signal);
      if (!this.deps.isCurrent(generation) || epoch !== this.preloadEpoch || controller.signal.aborted) return;
      const current = await this.deps.queue();
      if (!this.deps.isCurrent(generation) || epoch !== this.preloadEpoch || !current?.eligible
        || current.from !== state.trackId || current.song?.id !== song.id || track.trial) return;
      const response = await this.deps.request("/prepare", generation, {
        fromTrackId: state.trackId, revision: ++this.prepareRevision, streamId,
        trackId: String(song.id), url: track.url, title: track.name || song.name,
        source: track.source,
        ...this.deps.localPayload(track),
        artist: track.artist || song.artist, album: track.album || song.album, artUrl: track.cover || song.cover,
        duration: song.duration, crossfade: this.deps.options.crossfade?.(),
        transitionMode: this.deps.options.transitionMode?.() ?? "auto",
        crossfadeSeconds: this.deps.options.crossfadeSeconds?.(),
        preloadNext: this.deps.options.preloadNext?.() === true,
      });
      if (!this.deps.isCurrent(generation) || epoch !== this.preloadEpoch) return;
      if (!response.ok) throw new Error("下一首预加载失败");
      this.status = `正在缓冲下一首：${song.name}`;
      this.queuedAlternate = track.source === "unblock";
    })().catch(error => {
      if (this.deps.isCurrent(generation) && epoch === this.preloadEpoch && !controller.signal.aborted) {
        console.warn("[NEMusic] crossfade preload", error);
        this.status = `预载失败：${error instanceof Error ? error.message : String(error)}`;
      }
    });
  }
}
