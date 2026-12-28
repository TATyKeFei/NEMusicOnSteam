import * as audioScripts from "./external-audio-player.ts";
import type { AudioRuntime } from "./audio-runtime.ts";
import type { DownloadTrack, DownloadSong } from "../download/download-player.ts";
import { PreloadManager } from "./preload-manager.ts";
import { TransportState } from "./transport-state.ts";
import { VolumeSync } from "./volume-sync.ts";
import type { CrossfadeMode, TransitionMode } from "../settings/settings.ts";
import type { Command } from "../mpris/mpris-player.ts";
import type { ExternalPlayback, TrackState } from "../mpris/mpris.ts";
import { emptyExternalAudioState, normalizeExternalAudioState, type ExternalAudioPayload } from "./external-audio-state.ts";

const FAILURE_REASONS: Record<string, string> = {
  retry: "辅助进程启动失败，正在重试",
  "asset-helper": "插件包缺少播放辅助进程脚本",
  "write-helper": "无法写入播放辅助进程脚本",
  "write-token": "无法写入辅助进程令牌",
  spawn: "辅助进程启动后没有监听端口",
  "asset-playback-http": "插件包缺少 backend/playback_http.py",
  "write-playback-http": "无法写入播放辅助进程接口模块",
  "asset-pcm-mixer": "插件包缺少歌曲衔接模块",
  "write-pcm-mixer": "无法写入歌曲衔接模块",
};

function describeFailure(result: string, name: string): string {
  const match = /^!([a-z-]+)(?::(.*))?$/.exec(result);
  const code = match?.[1] ?? "";
  const detail = match?.[2] ?? "";
  if (code === "mkdir") return `${name} 不可用：无法创建运行目录 ${detail}`;
  const reason = FAILURE_REASONS[code];
  if (reason) return `${name} 不可用：${reason}${detail ? `（${detail}）` : ""}`;
  return `${name} 不可用；请检查辅助进程和连接配置`;
}

export type ExternalAudioOptions = {
  localDownloads?: () => { enabled: boolean; directory: string };
  name: string;
  endpoint: () => Promise<string>;
  configuration?: () => unknown;
  supportsRate?: boolean;
  quality: () => number;
  commandWeb: (command: Command) => Promise<boolean>;
  resolveTrack?: (quality: number, signal?: AbortSignal) => Promise<DownloadTrack>;
  holdWebDuringResolution?: () => boolean;
  crossfade?: () => CrossfadeMode;
  transitionMode?: () => TransitionMode;
  crossfadeSeconds?: () => number;
  preloadNext?: () => boolean;
  stopAfterTrack?: () => boolean;
  resolveNextTrack?: (quality: number, song: DownloadSong, signal?: AbortSignal) => Promise<DownloadTrack>;
};

// 进度门槛要远大于 tick 间隔：两边都在走表，读数天然差着几十毫秒，太敏感会拿 seek 打架。
// 用户拖进度条一次跳的都是好几秒，1.5 秒的门槛足够把拖动和正常漂移分开。
const SEEK_EPSILON = 1.5;

// 网页 store 记着这些状态，外部播放器 只是跟着走的输出端，命令必须先落到网页再发给 外部播放器。
const WEB_AUTHORED_COMMANDS = ["volume", "seek", "setposition", "rate", "shuffle", "loop"];

export class ExternalAudioBridge implements ExternalPlayback {
  private timer = 0;
  private busy = false;
  private refreshPending = false;
  private readonly listeners = new Set<() => void>();
  private enabled = false;
  private generation = 0;
  private requests: AbortController | null = null;
  private stopping: Promise<void> | null = null;
  private endpoint: string | null = null;
  private token: string | null = null;
  private state: TrackState = emptyExternalAudioState();
  private status = "尚未连接";
  private devices: { name: string; description: string }[] = [];
  private readonly runtime: AudioRuntime;
  private readonly preload: PreloadManager;
  private transport = new TransportState();
  private volume = new VolumeSync();
  private lastWebTrackId = "";
  private alternateTrack = false;
  private handoff: { from: string; to: string } | null = null;
  private lastHandoffId = "";
  private ignoreHandoffs = false;
  private webClockPosition: number | null = null;
  private webClockTarget: number | null = null;
  private readonly options: ExternalAudioOptions;
  private muteInstalled = false;
  private unsubscribePlayback: (() => void) | null = null;

  constructor(options: ExternalAudioOptions, runtime: AudioRuntime) {
    this.options = options;
    this.runtime = runtime;
    this.preload = new PreloadManager({
      options, queue: runtime.queue, snapshot: runtime.snapshot,
      isCurrent: generation => this.isCurrent(generation),
      request: (path, generation, body) => this.request(path, generation, body),
      resolveLocal: (id, generation) => this.resolveLocal(id, generation),
      localPayload: track => this.localPayload(track),
      reload: (web, autoplay, generation) => this.loadFromWeb(web, autoplay, generation),
    });
  }

  start(): void {
    if (!this.runtime.isLinux()) {
      this.status = `仅 Linux 支持 ${this.options.name} 后端`;
    }
  }

  setEnabled(enabled: boolean, restoreWeb = true): void {
    if (enabled === this.enabled) return;
    const generation = ++this.generation;
    this.enabled = enabled;
    if (!enabled) {
      this.unsubscribePlayback?.();
      this.unsubscribePlayback = null;
      this.refreshPending = false;
      this.volume = new VolumeSync();
      const resume = this.transport.shouldResume(this.state.playbackStatus);
      this.transport = new TransportState();
      this.runtime.clearInterval(this.timer);
      this.timer = 0;
      this.requests?.abort();
      if (!this.stopping) {
        const stopping = this.stop(resume, restoreWeb);
        this.stopping = stopping;
        const clearStopping = () => {
          if (this.stopping === stopping) this.stopping = null;
        };
        void stopping.then(clearStopping, clearStopping);
      }
      return;
    }
    if (!this.runtime.isLinux()) {
      this.status = `仅 Linux 支持 ${this.options.name} 后端`;
      return;
    }
    const start = (): void => {
      if (!this.enabled || generation !== this.generation) return;
      this.requests = new AbortController();
      this.timer = this.runtime.setInterval((): void => void this.tick(), 500);
      this.unsubscribePlayback = this.runtime.listen(state => {
        if (state.trackId && state.trackId !== this.lastWebTrackId && this.isCurrent(generation)) this.requestRefresh();
        if (!this.isCurrent(generation) || !this.volume.observe(state.volume)) return;
        if (!this.endpoint || !this.token || !this.state.active || this.state.volume === null) return;
        void this.syncVolume(generation).catch(error => {
          if (this.isCurrent(generation)) console.warn(`[NEMusic] ${this.options.name} volume`, error);
        });
      });
      void this.tick();
    };
    if (this.stopping) void this.stopping.then(start, start);
    else start();
  }

  reconnect(): void {
    if (!this.enabled) return;
    this.setEnabled(false, false);
    this.setEnabled(true);
  }

  whenStopped(): Promise<void> {
    return this.stopping ?? Promise.resolve();
  }

  getStatus(): string {
    return this.status;
  }

  snapshot(): TrackState {
    return { ...this.state };
  }

  audioDevices(): { name: string; description: string }[] { return this.devices.map(item => ({ ...item })); }
  getPreloadStatus(): string { return this.preload.description; }

  async command(command: Command): Promise<boolean> {
    const generation = this.generation;
    if (!this.isCurrent(generation)) return false;
    try {
      const revision = this.transport.begin(command.action, this.state.playbackStatus);
      const handled = await this.executeCommand(command, generation, revision);
      if (handled && this.isCurrent(generation) && revision === this.transport.revision) {
        if (command.action === "pause") this.state.playbackStatus = "Paused";
        if (command.action === "play") this.state.playbackStatus = "Playing";
      }
      return handled;
    } catch (error) {
      if (!this.isCurrent(generation)) return false;
      throw error;
    }
  }

  private async executeCommand(command: Command, generation: number, revision: number, ended = false): Promise<boolean> {
    if (command.action === "rate" && this.options.supportsRate === false) return false;
    if (command.action === "next" || command.action === "previous") {
      const autoplay = ended || this.state.playbackStatus === "Playing" || this.transport.awaitingTrack;
      this.handoff = null;
      this.ignoreHandoffs = true;
      this.preload.clear();
      if (this.usesPcm() && this.endpoint) {
        await this.request("/command", generation, { action: "pause" });
        if (!this.isCurrent(generation)) return false;
      }
      await this.runtime.evaluate(audioScripts.allowWebActionScript(command.action));
      if (!this.isCurrent(generation)) return false;
      const handled = await this.options.commandWeb(command);
      if (!this.isCurrent(generation)) return false;
      await this.runtime.evaluate(audioScripts.CLEAR_WEB_ACTION_SCRIPT);
      if (!this.isCurrent(generation)) return false;
      if (revision !== this.transport.revision) return handled;
      if (handled) {
        this.transport.switched(autoplay);
      } else {
        this.ignoreHandoffs = false;
        if (autoplay && this.usesPcm() && this.endpoint) {
          await this.request("/command", generation, { action: "play" });
        }
      }
      return handled;
    }
    if (!this.endpoint || !this.token) return false;
    if (["seek", "setposition", "stop", "loop", "shuffle"].includes(command.action)) {
      this.preload.clear();
      this.webClockPosition = null;
      this.webClockTarget = null;
    }
    // 网页 store 是音量/进度/倍速/循环/随机的唯一来源：这些命令先写网页再动 外部播放器。
    // 顺序反了会在"外部播放器 已新、网页还旧"的窗口里被 tick 的对账把 外部播放器 拽回旧值。
    if (WEB_AUTHORED_COMMANDS.includes(command.action)) {
      await this.options.commandWeb(command);
      if (!this.isCurrent(generation)) return false;
    }
    if (command.action === "volume") {
      if (!Number.isFinite(command.value)) return false;
      this.volume.observe(Number(command.value));
      await this.syncVolume(generation);
      return this.isCurrent(generation);
    }
    const backendCommand = command.action === "loop" && this.options.stopAfterTrack?.() ? { ...command, value: "None" } : command;
    const response = await this.request("/command", generation, backendCommand);
    if (!this.isCurrent(generation)) return false;
    const payload = (await response.json()) as { handled?: boolean };
    return this.isCurrent(generation) && response.ok && payload.handled === true;
  }

  private isCurrent(generation: number): boolean {
    return this.enabled && this.timer !== 0 && generation === this.generation;
  }

  private syncVolume(generation: number): Promise<void> {
    return this.volume.sync(async volume => {
      if (!this.isCurrent(generation)) return;
      const response = await this.request("/command", generation, { action: "volume", value: volume });
      if (!this.isCurrent(generation)) return;
      const payload = await response.json() as { handled?: boolean; error?: string };
      if (!this.isCurrent(generation)) return;
      if (!response.ok || !payload.handled) throw new Error(payload.error || this.options.name + " 音量调整失败");
      this.state.volume = volume;
    });
  }

  private async connect(generation: number): Promise<boolean> {
    if (this.endpoint && this.token) return true;
    const result = await this.options.endpoint();
    if (!this.isCurrent(generation)) return false;
    const separator = result.lastIndexOf("|");
    if (separator < 0) {
      this.status = describeFailure(result, this.options.name);
      return false;
    }
    this.endpoint = result.slice(0, separator);
    this.token = result.slice(separator + 1);
    if (this.options.configuration) {
      const response = await this.request("/configure", generation, this.options.configuration());
      if (!this.isCurrent(generation)) return false;
      if (!response.ok) {
        const payload = await response.json() as { error?: string };
        throw new Error(payload.error || "连接配置失败");
      }
    }
    this.status = `${this.options.name} 已连接`;
    return true;
  }

  private async request(path: string, generation: number, body?: unknown): Promise<Response> {
    if (!this.isCurrent(generation) || !this.endpoint || !this.token) throw new Error(`${this.options.name} 后端已关闭`);
    return this.runtime.fetch(`${this.endpoint}${path}`, {
      method: body == null ? "GET" : "POST",
      headers: { "X-NEMusic-Token": this.token!, ...(body == null ? {} : { "Content-Type": "application/json" }) },
      body: body == null ? undefined : JSON.stringify(body),
      signal: this.requests?.signal,
    });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  requestRefresh(): void {
    if (!this.timer) return;
    this.refreshPending = true;
    void this.tick();
  }

  private async pollWebControls(generation: number): Promise<void> {
    const actions = await this.runtime.evaluate(audioScripts.EXTERNAL_CONTROL_POLL_SCRIPT);
    if (!this.isCurrent(generation)) return;
    if ((actions as { installed?: boolean } | null)?.installed !== true) {
      await this.runtime.evaluate(audioScripts.EXTERNAL_CONTROL_INSTALL_SCRIPT);
      if (!this.isCurrent(generation)) return;
    }
    const queued = Array.isArray(actions) ? actions : (actions as { actions?: unknown } | null)?.actions;
    if (Array.isArray(queued)) {
      for (const action of queued) {
        if (action === "next" || action === "previous" || action === "playpause") {
          await this.command({ action });
          if (!this.isCurrent(generation)) return;
        }
      }
    }
    // 先静音再读快照：新一首歌的游离 audio 可能这一 tick 才被 Howler 拿出来。
    const muted = this.muteInstalled ? await this.runtime.evaluate(audioScripts.EXTERNAL_MUTE_POLL_SCRIPT) : false;
    if (!this.isCurrent(generation)) return;
    if (muted !== true) await this.runtime.evaluate(audioScripts.EXTERNAL_MUTE_SCRIPT);
    if (this.isCurrent(generation)) this.muteInstalled = true;
  }

  private async readBackend(web: TrackState | null, generation: number, revision: number): Promise<ExternalAudioPayload | null> {
    const current = () => this.isCurrent(generation) && revision === this.transport.revision;
    let earlyPayload: ExternalAudioPayload | null = null;
    if (this.usesPcm()) {
      const response = await this.request("/state", generation);
      if (!current()) return null;
      if (response.ok) earlyPayload = await response.json() as ExternalAudioPayload;
      if (!current()) return null;
      if (!this.ignoreHandoffs && earlyPayload?.handoffId && earlyPayload.handoffId !== this.lastHandoffId) {
        this.lastHandoffId = earlyPayload.handoffId;
        if (earlyPayload.handoffFrom === this.lastWebTrackId || earlyPayload.trackId === web?.trackId) {
          this.handoff = { from: earlyPayload.handoffFrom || "", to: String(earlyPayload.trackId || "") };
          this.preload.clear();
          this.alternateTrack = this.preload.alternate;
          this.webClockPosition = null;
          this.webClockTarget = null;
          if (web?.trackId === this.handoff.from) {
            const adopted = await this.runtime.adopt(this.handoff.from, this.handoff.to);
            if (!current()) return null;
            if (!adopted) {
              await this.loadFromWeb({ ...web, position: 0 }, this.shouldAutoplay(web), generation);
              return null;
            }
          }
        }
      }
    }
    if (this.handoff && web?.trackId === this.handoff.to) {
      this.lastWebTrackId = web.trackId;
      this.handoff = null;
    } else if (this.handoff && web?.trackId && web.trackId !== this.handoff.from) {
      this.handoff = null;
    }
    if (!this.handoff && web?.trackId && web.trackId !== this.lastWebTrackId) {
      if (web.trackId === this.state.trackId) {
        this.lastWebTrackId = web.trackId;
      } else {
        await this.loadFromWeb(web, this.shouldAutoplay(web), generation);
        if (!current()) return null;
        earlyPayload = null;
      }
    }
    if (earlyPayload) return earlyPayload;
    const response = await this.request("/state", generation);
    if (!current()) return null;
    if (!response.ok) {
      const failure = await response.json() as { error?: string };
      throw new Error(failure.error || `${this.options.name} state failed: ${response.status}`);
    }
    return await response.json() as ExternalAudioPayload;
  }

  private async syncPosition(next: TrackState, web: TrackState | null, pcm: boolean, generation: number): Promise<void> {
    // 网页的进度条也是 div[role=slider]，拖完没有事件可听，只能靠快照发现。
    // 只在两边同一首且都在播时对账——暂停中 seek 会把刚按住的 外部播放器 拽走；
    // position 为 0 视作读不到进度（页面还没量出来），否则会把 外部播放器 甩回开头。
    const revision = this.transport.revision;
    if (!pcm && !this.alternateTrack && next.active && web?.canSeek && web.trackId && web.trackId === next.trackId
      && next.playbackStatus === "Playing" && web.playbackStatus === "Playing"
      && web.position > 0 && Math.abs(web.position - next.position) > SEEK_EPSILON) {
      await this.request("/command", generation, { action: "setposition", value: Math.round(web.position * 1_000_000) });
      if (!this.isCurrent(generation) || revision !== this.transport.revision) return;
      next.position = web.position;
    }
    if (pcm && next.playbackStatus !== "Stopped" && web?.trackId === next.trackId && web.canSeek && !this.handoff) {
      const moved = this.webClockPosition !== null && Math.abs(web.position - this.webClockPosition) > SEEK_EPSILON;
      const acknowledged = this.webClockTarget !== null && Math.abs(web.position - this.webClockTarget) <= SEEK_EPSILON;
      if (moved && !acknowledged) {
        this.preload.clear();
        await this.request("/command", generation, { action: "setposition", value: Math.round(web.position * 1_000_000) });
        if (!this.isCurrent(generation) || revision !== this.transport.revision) return;
        next.position = web.position;
      }
      if (this.webClockPosition !== null || acknowledged) this.webClockPosition = web.position;
    }
  }

  private async syncPage(next: TrackState, web: TrackState | null, payload: ExternalAudioPayload, generation: number): Promise<void> {
    const revision = this.transport.revision;
    const error = payload.playbackError || payload.error;
    this.status = error ? `${this.options.name}：${error}`
      : this.handoff ? `${this.options.name} 已衔接，等待网页切歌` : `${this.options.name} 已连接${payload.audioDeviceStatus ? `；${payload.audioDeviceStatus}` : ""}`;
    // 外部播放器 是唯一的音频出口：它停了页面就必须停，否则页面会静音地把整首歌播完再自动
    // 切歌，新歌又会把暂停中的 外部播放器 拉起来。切歌过渡期不许按停。
    await this.runtime.evaluate(audioScripts.externalSyncScript(next.playbackStatus === "Playing", !this.transport.awaitingTrack,
      this.alternateTrack || payload.pcm === true), { userGesture: true });
    if (!this.isCurrent(generation) || revision !== this.transport.revision) return;
    if (payload.pcm && web?.trackId === next.trackId && !this.handoff) {
      const updated = await this.runtime.clock(next.trackId, next.position, next.playbackStatus === "Playing");
      if (!this.isCurrent(generation) || revision !== this.transport.revision) return;
      if (updated === true) this.webClockTarget = next.position;
    }
  }

  private async tick(): Promise<void> {
    if (this.busy || !this.timer) return;
    const fresh = this.refreshPending;
    this.refreshPending = false;
    const generation = this.generation;
    this.busy = true;
    try {
      if (!fresh) this.transport.tick();
      if (!(await this.connect(generation)) || !this.isCurrent(generation)) return;
      await this.pollWebControls(generation);
      if (!this.isCurrent(generation)) return;
      const transportEpoch = this.transport.revision;
      const volumeRevision = this.volume.revision;
      const awaitingClock = this.webClockTarget !== null && this.webClockPosition === null;
      const web = await this.runtime.snapshot(fresh || awaitingClock);
      if (!this.isCurrent(generation)) return;
      this.volume.observe(web?.volume, volumeRevision);
      if (transportEpoch !== this.transport.revision) return;
      const payload = await this.readBackend(web, generation, transportEpoch);
      if (!payload || !this.isCurrent(generation) || transportEpoch !== this.transport.revision) return;
      const next = normalizeExternalAudioState(payload, web);
      if (Array.isArray(payload.audioDevices)) this.devices = payload.audioDevices;
      this.preload.observe(payload);
      if (next.active && this.volume.needsSync(next.volume)) {
        await this.syncVolume(generation);
        if (!this.isCurrent(generation)) return;
        next.volume = this.volume.value;
      }
      if (transportEpoch !== this.transport.revision) return;
      await this.syncPosition(next, web, !!payload.pcm, generation);
      if (!this.isCurrent(generation) || transportEpoch !== this.transport.revision) return;
      const resumePosition = next.position || this.state.position;
      const alternatePlaying = this.alternateTrack && this.state.playbackStatus === "Playing";
      const recovery = this.transport.observe(next, {
        previous: this.state, web, lastWebId: this.lastWebTrackId,
        handoff: !!this.handoff, alternatePlaying, interrupted: !!payload.playbackError,
      });
      if (next.active && next.volume != null && this.volume.value != null) next.volume = this.volume.value;
      this.state = next;
      for (const listener of this.listeners) listener();
      if (!this.isCurrent(generation) || transportEpoch !== this.transport.revision) return;
      if (payload.pcm && next.playbackStatus !== "Stopped" && !this.handoff && !this.transport.stopped) {
        await this.preload.update(next, generation, payload.streamId || "");
        if (!this.isCurrent(generation)) return;
      }
      if (this.transport.revision !== transportEpoch) return;
      if (recovery === "retry" && web) {
        this.status = this.options.name + "：" + payload.playbackError + "，正在尝试续播";
        await this.loadFromWeb(web, true, generation, resumePosition);
        return;
      }
      if (recovery === "advance") {
        if (this.options.stopAfterTrack?.()) await this.command({ action: "pause" });
        else await this.executeCommand({ action: "next" }, generation, this.transport.begin("next", next.playbackStatus), true);
        if (!this.isCurrent(generation)) return;
      } else if (recovery === "reload" && web) {
        await this.loadFromWeb(web, this.shouldAutoplay(web) || alternatePlaying, generation);
        if (!this.isCurrent(generation)) return;
      }
      await this.syncPage(next, web, payload, generation);
    } catch (error) {
      if (!this.isCurrent(generation)) return;
      console.warn(`[NEMusic] ${this.options.name} bridge`, error);
      this.status = error instanceof Error ? `${this.options.name} 连接失败：${error.message}` : `${this.options.name} 连接失败`;
      this.endpoint = null;
      this.token = null;
    } finally {
      this.busy = false;
      if ((generation !== this.generation || this.refreshPending) && this.timer) void this.tick();
    }
  }

  /** 页面状态自己会撒谎（切歌的瞬间可能还挂着旧的 Paused），外部播放器 的状态才是准的。 */
  private shouldAutoplay(web: TrackState): boolean {
    return this.transport.shouldAutoplay(web, this.state.playbackStatus);
  }

  private usesPcm(): boolean {
    return Boolean(this.options.preloadNext?.() || (this.options.crossfade?.() && this.options.crossfade() !== "off"));
  }

  private async resolveLocal(songId: string, generation: number): Promise<DownloadTrack | null> {
    const settings = this.options.localDownloads?.();
    if (!settings?.enabled || this.options.name !== "mpv" || !/^\d+$/.test(songId)) return null;
    const response = await this.request("/local-track", generation, { songId, quality: this.options.quality(), directory: settings.directory });
    if (!response.ok) return null;
    const payload = await response.json() as { available?: boolean };
    return payload.available ? { url: `local:${songId}`, source: "local", name: "", artist: "", album: "", cover: "",
      type: "", size: 0, br: 0, level: "", songId: Number(songId) } : null;
  }

  private localPayload(track: DownloadTrack): Record<string, unknown> {
    return track.source === "local" ? { localTrack: { songId: track.songId, quality: this.options.quality(), directory: this.options.localDownloads?.().directory } } : {};
  }

  private async loadFromWeb(web: TrackState, autoplay: boolean, generation: number, resumePosition?: number): Promise<void> {
    this.preload.clear();
    this.handoff = null;
    this.webClockPosition = null;
    this.webClockTarget = null;
    const transportEpoch = this.transport.revision;
    let crossfade: CrossfadeMode = this.options.transitionMode?.() === "none" ? "off" : this.options.crossfade?.() ?? "off";
    let preloadNext = this.options.preloadNext?.() === true;
    if (crossfade !== "off" || preloadNext) {
      const queue = await this.runtime.queue();
      if (!this.isCurrent(generation)) return;
      if (!queue?.eligible || web.loopStatus === "Track" || web.shuffle) { crossfade = "off"; preloadNext = false; }
    }
    if (this.options.holdWebDuringResolution?.() || crossfade !== "off" || preloadNext) {
      await this.runtime.evaluate(audioScripts.externalSyncScript(false, true), { userGesture: true });
      if (!this.isCurrent(generation)) return;
    }
    const local = await this.resolveLocal(web.trackId, generation);
    if (!this.isCurrent(generation)) return;
    const track = local ?? (this.options.resolveTrack
      ? await this.options.resolveTrack(this.options.quality(), this.requests?.signal)
      : await this.runtime.download(this.options.quality()));
    if (!this.isCurrent(generation)) return;
    if (!track?.url || (track.source !== "local" && !/^https?:/.test(track.url))) {
      throw new Error(`网易云没有返回可供 ${this.options.name} 播放的音频地址`);
    }
    if (this.options.resolveTrack) {
      const current = await this.runtime.snapshot(true);
      if (!this.isCurrent(generation) || current?.trackId !== web.trackId) return;
    }
    await this.runtime.evaluate(audioScripts.EXTERNAL_MUTE_SCRIPT);
    if (!this.isCurrent(generation)) return;
    if (transportEpoch !== this.transport.revision && this.transport.stopped) {
      this.lastWebTrackId = web.trackId;
      return;
    }
    if (resumePosition !== undefined && transportEpoch !== this.transport.revision) return;
    this.alternateTrack = track.source === "unblock";
    const switchingTrack = this.lastWebTrackId !== "" && this.lastWebTrackId !== web.trackId;
    const pcm = !track.trial && (crossfade !== "off" || preloadNext);
    const position = pcm && switchingTrack ? 0 : resumePosition ?? web.position;
    const loadEpoch = this.transport.revision;
    const response = await this.request("/load", generation, {
      url: track.url,
      ...this.localPayload(track),
      title: track.name || web.title,
      artist: track.artist || web.artist,
      album: track.album || web.album,
      artUrl: track.cover || web.artUrl,
      trackId: web.trackId,
      source: track.source,
      duration: web.duration,
      loopStatus: this.options.stopAfterTrack?.() ? "None" : web.loopStatus,
      crossfade: track.trial ? "off" : crossfade,
      transitionMode: crossfade === "off" ? "none" : this.options.transitionMode?.() ?? "auto",
      crossfadeSeconds: this.options.crossfadeSeconds?.(),
      preloadNext: !track.trial && preloadNext,
      position,
      autoplay: transportEpoch === this.transport.revision ? autoplay : this.transport.playRequested,
      // 外部播放器 的初始音量是 100%：不把网页音量带上，从网页切过来就是一声爆音。
      volume: this.volume.value ?? web.volume,
    });
    if (!this.isCurrent(generation)) return;
    if (!response.ok) {
      let message = `${this.options.name} load failed: ${response.status}`;
      try {
        const payload = (await response.json()) as { error?: string };
        if (payload.error) message = payload.error;
      } catch {}
      throw new Error(message);
    }
    this.lastWebTrackId = web.trackId;
    // 记下已装载的歌曲，但保留请求发出之后收到的控制命令。
    if (loadEpoch !== this.transport.revision) return;
    if (pcm && !switchingTrack && resumePosition === undefined) this.webClockPosition = position;
    this.transport.loaded();
    this.ignoreHandoffs = false;
  }

  private async stop(resume: boolean, restoreWeb: boolean): Promise<void> {
    const endpoint = this.endpoint;
    const token = this.token;
    // resume 由调用方在清标志之前算好：外部播放器 没了页面得自己出声，除非用户本来就是按停/
    // 暂停的——那种情况页面也一直被我们按在暂停上，接回去反而会凭空开始播。
    this.endpoint = null;
    this.token = null;
    this.muteInstalled = false;
    this.lastWebTrackId = "";
    this.preload.clear();
    this.handoff = null;
    this.lastHandoffId = "";
    this.ignoreHandoffs = false;
    this.webClockPosition = null;
    this.webClockTarget = null;
    this.alternateTrack = false;
    this.state = emptyExternalAudioState();
    if (restoreWeb) {
      try {
        await this.runtime.evaluate(audioScripts.externalUnmuteScript(resume), { userGesture: true });
      } catch {}
    }
    if (endpoint && token) {
      try {
        await this.runtime.fetch(`${endpoint}/shutdown`, { method: "POST", headers: { "X-NEMusic-Token": token }, keepalive: true });
      } catch {}
    }
  }
}
