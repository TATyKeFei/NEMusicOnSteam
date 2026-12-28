import type { TrackState } from "../mpris/mpris.ts";

type PlaybackStatus = TrackState["playbackStatus"];
type Intent = "none" | "stop" | "play" | "pause";
type Recovery = "none" | "advance" | "retry" | "reload";

// 切歌时网页可能暂时显示暂停。若切歌没有生效，等待 12 次定时轮询后重新跟随实际状态。
const AUTOPLAY_TICKS = 12;
const TRANSPORT_COMMANDS = ["play", "pause", "playpause", "stop", "next", "previous", "seek", "setposition", "loop", "shuffle"];

type RecoveryContext = {
  previous: TrackState;
  web: TrackState | null;
  lastWebId: string;
  handoff: boolean;
  alternatePlaying: boolean;
  interrupted: boolean;
};

export class TransportState {
  private intent: Intent = "none";
  private autoplayTicks = 0;
  private previousStatus: PlaybackStatus = "Stopped";
  private retried = false;
  private version = 0;

  get revision(): number { return this.version; }
  get stopped(): boolean { return this.intent === "stop"; }
  get playRequested(): boolean { return this.intent === "play"; }
  get awaitingTrack(): boolean { return this.autoplayTicks > 0; }

  begin(action: string, status: PlaybackStatus): number {
    if (TRANSPORT_COMMANDS.includes(action)) this.version++;
    if (["seek", "setposition", "stop", "loop", "shuffle"].includes(action)) this.retried = false;
    if (action === "playpause") action = status === "Playing" ? "pause" : "play";
    if (action === "play" || action === "stop" || action === "pause") {
      // 暂停已经停止的后端不能解除 stop 对掉轨恢复的限制。
      if (action !== "pause" || !this.stopped) this.intent = action;
      if (action !== "play") this.autoplayTicks = 0;
    }
    return this.version;
  }

  tick(): void {
    if (this.awaitingTrack) this.autoplayTicks--;
  }

  switched(autoplay: boolean): void {
    if (autoplay) this.autoplayTicks = AUTOPLAY_TICKS;
    if (this.stopped) this.intent = "none";
  }

  loaded(): void {
    this.intent = "none";
    this.autoplayTicks = 0;
  }

  shouldResume(status: PlaybackStatus): boolean {
    return !this.stopped && this.intent !== "pause" && status !== "Paused";
  }

  shouldAutoplay(web: TrackState, status: PlaybackStatus): boolean {
    return this.intent !== "pause" && (this.awaitingTrack || this.playRequested
      || (web.playbackStatus === "Playing" && status !== "Paused"));
  }

  observe(next: TrackState, context: RecoveryContext): Recovery {
    const { previous, web, lastWebId, handoff, alternatePlaying, interrupted } = context;
    const sameTrack = next.trackId === previous.trackId && next.trackId === lastWebId;
    if (next.active && !sameTrack) this.retried = false;
    const wasPlaying = this.previousStatus === "Playing";
    const wasStopped = this.previousStatus === "Stopped";
    this.previousStatus = next.playbackStatus;
    if (next.playbackStatus === "Playing" && this.playRequested) this.intent = "none";
    if (this.stopped || this.intent === "pause") return "none";

    // 自然结束时后端仍然持有原来的文件。若辅助进程重启丢了文件，只恢复原曲。
    if (next.active && sameTrack && wasPlaying && next.playbackStatus === "Stopped" && !handoff && !this.awaitingTrack) {
      if (!interrupted) return next.trackId ? "advance" : "none";
      if (!this.retried && web?.trackId === next.trackId) {
        this.retried = true;
        return "retry";
      }
    }
    if (!next.active && web?.trackId && web.trackId === lastWebId
      && (!this.retried || !wasStopped || this.playRequested)
      && (web.playbackStatus === "Playing" || this.playRequested || alternatePlaying)) return "reload";
    return "none";
  }
}
