import type { EvaluateOptions } from "./player-target.ts";
import type { MprisBridge, TrackState } from "../mpris/mpris.ts";
import { commandScript, type Command } from "../mpris/mpris-player.ts";
import type { ExternalAudioBridge } from "../playback/external-audio.ts";
import type { PlaybackBackend } from "../settings/settings.ts";
import { SNAPSHOT_SCRIPT } from "./player-access.ts";

type EvaluateInPlayer = (expression: string, options?: EvaluateOptions) => Promise<unknown>;
type ExternalBackend = Pick<ExternalAudioBridge, "snapshot" | "command" | "setEnabled" | "whenStopped" | "reconnect">;

type Dependencies = {
  backend: () => PlaybackBackend;
  hasView: () => boolean;
  canPlay: () => boolean;
  isLinux: () => boolean;
  evaluate: EvaluateInPlayer;
  mpris: Pick<MprisBridge, "snapshot" | "setExternalPlayback">;
  mpv: ExternalBackend;
  mpd: ExternalBackend;
};

export class PlaybackCoordinator {
  private epoch = 0;
  private readonly dependencies: Dependencies;

  constructor(dependencies: Dependencies) {
    this.dependencies = dependencies;
  }

  private get external(): ExternalBackend | null {
    const backend = this.dependencies.backend();
    return backend === "web" ? null : this.dependencies[backend];
  }

  externalSnapshot(): TrackState | null {
    return this.external?.snapshot() ?? null;
  }

  async readState(webSource: "page" | "fresh" | "prefer-mpris"): Promise<TrackState | null> {
    const external = this.external;
    if (external) return external.snapshot();
    if (webSource === "prefer-mpris" && this.dependencies.isLinux()) return this.dependencies.mpris.snapshot();
    const options = webSource === "page" ? { awaitPromise: true } : webSource === "fresh" ? { fresh: true } : undefined;
    return await this.dependencies.evaluate(SNAPSHOT_SCRIPT, options) as TrackState | null;
  }

  async command(command: Command, trackId?: string): Promise<boolean> {
    const external = this.external;
    if (external) return external.command(command);
    return Boolean(await this.dependencies.evaluate(commandScript(command, trackId), { awaitPromise: true, userGesture: true }));
  }

  reconnect(): void {
    this.external?.reconnect();
  }

  apply(): void {
    const epoch = ++this.epoch;
    if (!this.dependencies.canPlay()) return;
    const selected = this.external;
    if (!this.dependencies.hasView() || !selected) {
      this.stop();
      return;
    }
    const previous = selected === this.dependencies.mpv ? this.dependencies.mpd : this.dependencies.mpv;
    previous.setEnabled(false);
    void previous.whenStopped().then(() => {
      if (epoch !== this.epoch || !this.dependencies.hasView() || !this.dependencies.canPlay() || this.external !== selected) return;
      this.dependencies.mpris.setExternalPlayback(selected);
      selected.setEnabled(true);
    });
  }

  stop(restoreWeb = true): void {
    this.epoch++;
    this.dependencies.mpris.setExternalPlayback(null);
    this.dependencies.mpv.setEnabled(false, restoreWeb);
    this.dependencies.mpd.setEnabled(false, restoreWeb);
  }
}
