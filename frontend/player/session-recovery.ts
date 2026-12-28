import type { TrackState } from "../mpris/mpris.ts";
import { EXTERNAL_MUTE_SCRIPT } from "../playback/external-audio-player.ts";
import type { PlayerSettings } from "../settings/settings.ts";
import type { tryEvaluateInPlayer } from "./player-target.ts";
import {
  playerRecoveryScript, PLAYER_RECOVERY_CHECKPOINT_SCRIPT, PLAYER_RECOVERY_CLEAR_SCRIPT,
  playerRestoreScript, type PlayerRecoverySnapshot,
} from "./player-recovery-player.ts";

type Dependencies = {
  evaluate: typeof tryEvaluateInPlayer;
  settings: () => Pick<PlayerSettings, "playbackBackend" | "restoreSession" | "resumeOnRestore">;
  external: () => TrackState | null;
  recoveryVolume: (volume: number) => number;
  read: () => PlayerRecoverySnapshot | null;
  save: (snapshot: PlayerRecoverySnapshot) => void;
};

type Checkpoint = {
  queueRevision?: string;
  snapshot?: Omit<PlayerRecoverySnapshot, "queue"> & { queue?: unknown[] };
};

export class SessionRecovery {
  private readonly deps: Dependencies;
  private latest: PlayerRecoverySnapshot | null = null;
  private pending: PlayerRecoverySnapshot | null = null;
  private queueRevision = "";
  private capturing = false;
  private initializing = false;
  private lastCapture = 0;
  private lastSave = 0;
  private page = 0;

  constructor(deps: Dependencies) { this.deps = deps; }

  get snapshot(): PlayerRecoverySnapshot | null { return this.latest; }
  get restoring(): boolean { return this.initializing || this.pending !== null; }
  get epoch(): number { return this.page; }

  // 同一个 BrowserView 可以加载多次。用文档序号隔离旧页面的异步读写。
  invalidate(): void {
    this.page++;
    this.initializing = false;
    this.queueRevision = "";
    this.capturing = false;
    this.lastCapture = 0;
  }

  beginPage(): void {
    this.invalidate();
    this.initializing = true;
  }

  finishPage(): void {
    this.initializing = false;
    this.pending = null;
  }

  replace(snapshot: PlayerRecoverySnapshot | null): void {
    this.invalidate();
    this.latest = this.pending = snapshot;
  }

  persist(paused = false): void {
    if (!this.deps.settings().restoreSession || !this.latest) return;
    this.deps.save(paused ? { ...this.latest, playing: false } : this.latest);
  }

  async capture(): Promise<void> {
    if (this.restoring || this.capturing || Date.now() - this.lastCapture < 2000) return;
    this.lastCapture = Date.now();
    this.capturing = true;
    const page = this.page;
    try {
      const state = await this.deps.evaluate(playerRecoveryScript(this.queueRevision), { retrySafe: true }) as Checkpoint | null;
      if (page !== this.page || !state?.snapshot) return;
      const queue = state.snapshot.queue ?? this.latest?.queue;
      if (!queue) { this.queueRevision = ""; return; }
      this.queueRevision = state.queueRevision ?? "";
      const external = this.deps.external();
      this.latest = {
        ...state.snapshot, queue,
        ...(external?.active ? { position: external.position, playing: external.playbackStatus === "Playing" } : {}),
        volume: this.deps.recoveryVolume(state.snapshot.volume),
      };
      if (this.deps.settings().restoreSession && Date.now() - this.lastSave >= 10000) {
        this.lastSave = Date.now();
        this.persist();
      }
    } catch (error) {
      if (page === this.page) console.warn("[NEMusic] player checkpoint", error);
    } finally {
      if (page === this.page) this.capturing = false;
    }
  }

  async restore(): Promise<boolean> {
    const page = this.page;
    const { evaluate, settings } = this.deps;
    // 换窗口时延续当前播放。跨会话恢复时才应用“自动续播”设置。
    if (!this.pending && settings().restoreSession) {
      const checkpoint = await evaluate(PLAYER_RECOVERY_CHECKPOINT_SCRIPT) as PlayerRecoverySnapshot | null;
      if (page !== this.page || !settings().restoreSession) return false;
      const saved = checkpoint ?? this.deps.read();
      if (saved) this.pending = { ...saved, playing: saved.playing && settings().resumeOnRestore };
    }
    if (!this.pending) return false;
    this.latest = this.pending;
    if (settings().playbackBackend !== "web") {
      const muted = await evaluate(EXTERNAL_MUTE_SCRIPT);
      if (page !== this.page) return false;
      if (muted == null) throw new Error("无法静音新网页，未恢复播放以免与外部播放器重叠");
    }
    const restored = await evaluate(playerRestoreScript(this.pending), { userGesture: true, awaitPromise: true });
    if (page !== this.page) return false;
    if (restored !== true) throw new Error("未能恢复原播放器状态");
    await evaluate(PLAYER_RECOVERY_CLEAR_SCRIPT);
    return page === this.page;
  }
}
