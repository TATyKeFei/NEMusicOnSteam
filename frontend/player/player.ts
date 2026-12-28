import { findModule } from "millennium";
import { PlayerChrome, type PlayerMode } from "../widget/chrome.ts";
import { LIBRARY_ENTRY_FALLBACK_CLASSES, type LibraryEntryClasses } from "../widget/library.ts";
import { NAV_SELECTED_CLASS } from "../widget/nav.ts";
import { isPlayerDocument, PLAYER_URL, PLAYER_USER_AGENT } from "../constants.ts";
import { DownloadBridge, type DownloadSnapshot } from "../download/download.ts";
import { mprisHelper } from "../runtime/mpris-helper.ts";
import { steamToast } from "../widget/toast.ts";
import type { Bounds } from "../widget/layout.ts";
import { MprisBridge, type TrackState } from "../mpris/mpris.ts";
import { MpvBridge, type PlaybackOptions } from "../playback/mpv.ts";
import { MpdBridge } from "../playback/mpd.ts";
import { WebPreloadBridge } from "../playback/web-preload.ts";
import { SleepTimer, type SleepSnapshot } from "../playback/sleep-timer.ts";
import { sleepGuardScript } from "../playback/sleep-player.ts";
import { saveSession, readSession, clearSession } from "./session.ts";
import { collectDiagnostics } from "../runtime/diagnostics.ts";
import { CAPABILITIES_SCRIPT, type PlayerCapabilities } from "./capabilities.ts";
import { FM_MODE_WATCH_SCRIPT } from "./fm-mode.ts";
import { GameProfileSession } from "../playback/game-profile.ts";
import { commandScript, type Command } from "../mpris/mpris-player.ts";
import { parseLyrics, songLyricsScript, type SongLyrics } from "../now-playing/lyrics.ts";
import { releasePlayerSession, preparePlayerTarget } from "./player-target.ts";
import { evaluateInPlayer, tryEvaluateInPlayer, PLAYER_TARGET_MISSING } from "./player-target.ts";
import { retirePlayerTargets } from "./player-recovery.ts";
import { PLAYER_READY_SCRIPT, type PlayerRecoverySnapshot } from "./player-recovery-player.ts";
import { PlayerViewport } from "./player-viewport.ts";
import { SessionRecovery } from "./session-recovery.ts";
import { appearanceScript } from "./appearance.ts";
import { RecognitionBridge } from "../recognition/recognition.ts";
import { FullscreenButtonBridge } from "../fullscreen/fullscreen.ts";
import { ViewBridges } from "./view-bridges.ts";
import { PlaybackCoordinator } from "./playback-coordinator.ts";
import { settingsEffectsFor } from "./settings-effects.ts";
import { PlayerWindowEvents } from "./window-events.ts";
import { QualityBridge, type QualitySnapshot } from "../quality/quality.ts";
import { TogetherBridge, type TogetherSnapshot } from "../together/together.ts";
import { UnblockBridge } from "../unblock/unblock.ts";
import type { IdentityVariant } from "../together/identity-player.ts";
import { browserStorage, readSettings, writeSettings, sanitizeSettings, notificationModeFor, type PlayerSettings } from "../settings/settings.ts";
import { STEAM_PAGE_FALLBACK_CLASSES, steamPageTransition, steamPageVisible, type SteamPageSelectors } from "./steam-page.ts";
import {
  BROWSER_VIEW_STACK_TOP,
  browserId,
  findMainPopup,
  sharedSteamClient,
  type BrowserView,
  type SteamClient,
  type SteamPopup,
  type SteamWindow,
} from "./steam.ts";
const TICK_MS = 1000;
const VIEW_NAME = "NEMusicOnSteam";
let nextViewId = 1;

function steamPageClasses(): SteamPageSelectors {
  try {
    const css = findModule((module) => typeof module?.MainBrowserContainer === "string");
    if (css == null) return STEAM_PAGE_FALLBACK_CLASSES;
    return {
      main: typeof css.MainBrowserContainer === "string" ? css.MainBrowserContainer : STEAM_PAGE_FALLBACK_CLASSES.main,
      external: typeof css.ExternalBrowserContainer === "string" ? css.ExternalBrowserContainer : STEAM_PAGE_FALLBACK_CLASSES.external,
    };
  } catch (error) {
    console.warn("[NEMusic] Steam page classes", error);
    return STEAM_PAGE_FALLBACK_CLASSES;
  }
}

function libraryEntryClasses(): LibraryEntryClasses {
  const classes = { ...LIBRARY_ENTRY_FALLBACK_CLASSES };
  try {
    const list = findModule(module => typeof module?.GameListHomeAndSearch === "string");
    const home = findModule(module => typeof module?.CollectionIconBox === "string" && typeof module?.Bar === "string");
    if (typeof list?.Container === "string") classes.container = list.Container;
    if (typeof home?.Bar === "string") classes.bar = home.Bar;
    if (typeof home?.Label === "string") classes.label = home.Label;
    if (typeof home?.Icon === "string") classes.icon = home.Icon;
  } catch (error) {
    console.warn("[NEMusic] library entry classes", error);
  }
  return classes;
}

function navigationSelectedClass(): string {
  try {
    const navigation = findModule(module => typeof module?.SuperNavMenu === "string" && typeof module?.Selected === "string");
    return navigation?.Selected ?? NAV_SELECTED_CLASS;
  } catch (error) {
    console.warn("[NEMusic] navigation selected class", error);
    return NAV_SELECTED_CLASS;
  }
}

export type SteamSettingsStatus = {
  entryStatus: () => "native" | "injected" | "waiting";
  open: (win: SteamWindow) => void;
};

export type PlayerSnapshot = {
  compatibility: { capabilities: PlayerCapabilities | null; status: string; checkedAt: number };
  gameProfile: ReturnType<GameProfileSession["snapshot"]>;
  mode: PlayerMode;
  status: string;
  hasView: boolean;
  throttlingSupported: boolean | null;
  mprisStatus: string;
  mprisCanReconnect: boolean;
  mpvStatus: string;
  mpdStatus: string;
  unblockStatus: string;
  recognitionStatus: string;
  settingsEntry: "native" | "injected" | "waiting";
  quality: QualitySnapshot;
  together: TogetherSnapshot;
  download: DownloadSnapshot;
  preloadStatus: string;
  audioDevices: { name: string; description: string }[];
  sleep: SleepSnapshot;
  settings: PlayerSettings;
};

export class PlayerController {
  private readonly chrome = new PlayerChrome();
  private readonly mpris: MprisBridge = new MprisBridge(() => { this.open(); }, () => { this.close(); }, () =>
    this.gameProfile.snapshot().muteNotifications || (this.settings.trackNotifyOnlyCollapsed && this.mode === "expanded" && !this.viewport.owner?.document.hidden) ? "none" : notificationModeFor(this.settings, "track"));
  private readonly unblock = new UnblockBridge(() => ({ enabled: this.settings.unblockEnabled, sources: this.settings.unblockSources }));
  private readonly externalOptions: PlaybackOptions = {
    quality: () => this.settings.downloadQuality,
    stopAfterTrack: () => this.sleep.snapshot().mode === "track",
    resolveTrack: (quality, signal) => this.unblock.resolve(quality, undefined, signal),
    holdWebDuringResolution: () => this.settings.unblockEnabled,
    commandWeb: async command => Boolean(await tryEvaluateInPlayer(commandScript(command), { userGesture: true, awaitPromise: true })),
  };
  private readonly mpv: MpvBridge = new MpvBridge({
    ...this.externalOptions,
    localDownloads: () => ({ enabled: this.settings.preferLocalDownloads, directory: this.settings.downloadDirectory }),
    crossfade: () => this.sleep.snapshot().mode === "track" || this.settings.mpvTransitionMode === "none" ? "off"
      : this.settings.mpvTransitionMode === "crossfade" ? "standard" : this.settings.mpvCrossfade,
    transitionMode: () => this.settings.mpvTransitionMode,
    crossfadeSeconds: () => this.settings.mpvCrossfadeSeconds,
    preloadNext: () => this.sleep.snapshot().mode !== "track" && this.settings.preloadNext,
    audioSettings: () => ({ loudness: this.settings.mpvLoudness, audioDevice: this.settings.audioOutputDevice }),
    resolveNextTrack: (quality, song, signal) => this.unblock.resolve(quality, song, signal),
  });
  private readonly mpd = new MpdBridge({
    ...this.externalOptions,
    settings: () => this.settings.mpd,
  });
  private readonly playback: PlaybackCoordinator = new PlaybackCoordinator({
    backend: () => this.settings.playbackBackend,
    hasView: () => this.viewport.view != null,
    canPlay: () => !this.recovery.restoring && this.compatibility.capabilities?.playback !== false,
    isLinux: () => /Linux/i.test(navigator.platform),
    evaluate: tryEvaluateInPlayer,
    mpris: this.mpris,
    mpv: this.mpv,
    mpd: this.mpd,
  });
  private readonly recognition = new RecognitionBridge({
    helper: mprisHelper,
    evaluate: expression => evaluateInPlayer(expression),
    supported: () => /Linux/i.test(navigator.platform),
    targetMissing: error => error instanceof Error && error.message === PLAYER_TARGET_MISSING,
  });
  private readonly fullscreenButton = new FullscreenButtonBridge();
  private readonly webPreload = new WebPreloadBridge(() => this.settings.playbackBackend === "web" && this.settings.preloadNext && this.sleep.snapshot().mode !== "track");
  private readonly sleep: SleepTimer = new SleepTimer({
    state: () => this.playback.readState("prefer-mpris"),
    pause: async () => { if (!await this.performCommand({ action: "pause" })) throw new Error("播放器没有响应暂停命令"); },
    volume: async value => { if (!await this.performCommand({ action: "volume", value })) throw new Error("播放器没有响应音量命令"); },
    guard: async id => {
      const result = this.loaded ? await tryEvaluateInPlayer(sleepGuardScript(id)) : null;
      if (id !== null && result !== true) throw new Error("无法设置网页停止保护，请等待播放器就绪后重试");
    },
    prepareEnd: () => { this.webPreload.refresh(); this.playback.reconnect(); },
    restoreEnd: () => { if (this.loaded && !this.shuttingDown) { this.webPreload.refresh(); this.playback.reconnect(); } },
    fadeSeconds: () => this.settings.sleepFadeSeconds,
  });
  private readonly quality = new QualityBridge();
  private readonly together = new TogetherBridge();
  private readonly download = new DownloadBridge(() => ({
    quality: this.settings.downloadQuality,
    directory: this.settings.downloadDirectory,
    nameTemplate: this.settings.downloadNameTemplate,
    notificationMode: notificationModeFor(this.settings, "download"),
    skipDuplicates: this.settings.skipDuplicateDownloads,
  }), {
    helper: mprisHelper,
    evaluate: expression => evaluateInPlayer(expression, { awaitPromise: true }),
    notify: steamToast,
    storage: browserStorage(),
  }, (quality, song) => this.unblock.resolve(quality, song));
  private readonly gameProfile: GameProfileSession = new GameProfileSession(
    () => this.playback.readState("fresh"),
    command => this.performCommand(command),
  );
  private readonly settingsEffects = {
    resetUnblock: () => this.unblock.reset(),
    installUnblockPageHook: () => this.unblock.installPageHook(),
    applyPlaybackBackend: () => this.applyPlaybackBackend(),
    reconnectMpd: () => this.mpd.reconnect(),
    reconnectMpv: () => this.mpv.reconnect(),
    clearSession: () => clearSession(browserStorage()),
    refreshWebPreload: () => this.webPreload.refresh(),
    applyAppearance: () => this.applyAppearance(),
  };
  private compatibility: PlayerSnapshot["compatibility"] = { capabilities: null, status: "打开播放器后检测网页兼容性", checkedAt: 0 };
  private capabilityPage: number | null = null;
  private capabilityCandidate = "";
  private readonly subscribers = new Set<(snapshot: PlayerSnapshot) => void>();
  private lastPublished = "";
  private readonly viewBridges = new ViewBridges([
    this.mpris, this.quality, this.together, this.download, this.webPreload,
  ]);
  private readonly headerButtons = new ViewBridges([this.recognition, this.fullscreenButton]);
  private steamPageSelectors: SteamPageSelectors = STEAM_PAGE_FALLBACK_CLASSES;
  private libraryClasses: LibraryEntryClasses = LIBRARY_ENTRY_FALLBACK_CLASSES;
  private selectedNavClass = NAV_SELECTED_CLASS;
  private steamPageShown: boolean | null = null;
  private yieldedForSteamPage = false;
  private settings: PlayerSettings = readSettings(browserStorage());
  private mode: PlayerMode = "closed";
  private status = "还没打开";
  private readonly viewport = new PlayerViewport({
    sharedClient: sharedSteamClient,
    mode: () => this.mode,
    settings: () => this.settings,
    loaded: () => this.loaded,
    render: () => this.render(),
    report: status => { this.status = status; },
  });
  private readonly recovery = new SessionRecovery({
    evaluate: tryEvaluateInPlayer,
    settings: () => this.settings,
    external: () => this.playback.externalSnapshot(),
    recoveryVolume: volume => this.gameProfile.recoveryVolume(this.sleep.recoveryVolume(volume)),
    read: () => readSession(browserStorage()),
    save: snapshot => saveSession(browserStorage(), snapshot),
  });
  private booted = false;
  private shuttingDown = false;
  private pendingOpen = false;
  private loaded = false;
  private initializationReloaded = false;
  private timer = 0;
  private destroying = false;
  private viewCreation: Promise<void> | null = null;
  private viewEpoch = 0;
  private recoveryFailed = false;
  private readonly steamSettings: SteamSettingsStatus | null;

  constructor(steamSettings?: SteamSettingsStatus) {
    this.steamSettings = steamSettings ?? null;
  }

  boot(): void {
    if (this.booted) return;
    this.shuttingDown = false;
    this.booted = true;
    this.settings = readSettings(browserStorage());
    try { writeSettings(browserStorage(), this.settings); } catch {}
    this.steamPageSelectors = steamPageClasses();
    this.libraryClasses = libraryEntryClasses();
    this.selectedNavClass = navigationSelectedClass();
    this.pendingOpen = this.settings.openOnStart;
    this.timer = window.setInterval(this.tick, TICK_MS);
    this.mpris.start();
    this.mpv.start();
    this.mpd.start();
    this.tick();
  }

  shutdown(): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.gameProfile.reset();
    this.recovery.persist();
    void this.sleep.cancel().catch(() => {});
    this.booted = false;
    this.pendingOpen = false;
    this.mode = "closed";
    if (this.viewport.fullscreen) this.viewport.setFullscreen(false);
    window.clearInterval(this.timer);
    this.timer = 0;
    this.windowEvents.unbind();
    this.stopExternalPlayback(false);
    this.destroyView();
    void this.mpris.stop();
    this.unblock.reset();
    this.viewport.forceThrottle(false);
    this.chrome.destroy();
    this.viewport.owner = null;
  }

  snapshot(): PlayerSnapshot {
    return {
      compatibility: { ...this.compatibility, capabilities: this.compatibility.capabilities ? { ...this.compatibility.capabilities } : null },
      gameProfile: this.gameProfile.snapshot(),
      mode: this.mode,
      status: this.status,
      hasView: this.viewport.view != null,
      throttlingSupported: this.viewport.throttlingSupported,
      mprisStatus: this.mpris.getStatus(),
      mprisCanReconnect: this.mpris.canReconnect(),
      mpvStatus: this.mpv.getStatus(),
      mpdStatus: this.mpd.getStatus(),
      unblockStatus: this.unblock.getStatus(),
      recognitionStatus: this.recognition.getStatus(),
      settingsEntry: this.steamSettings?.entryStatus() ?? "waiting",
      quality: this.quality.snapshot(),
      together: this.together.snapshot(),
      download: this.download.snapshot(),
      preloadStatus: this.settings.playbackBackend === "web" ? this.webPreload.getStatus()
        : this.settings.playbackBackend === "mpd" ? "MPD 使用自身缓冲"
          : !this.settings.preloadNext && this.settings.mpvTransitionMode === "none" ? "已关闭" : this.mpv.getPreloadStatus(),
      audioDevices: this.mpv.audioDevices(),
      sleep: this.sleep.snapshot(),
      settings: { ...this.settings, mpd: { ...this.settings.mpd }, unblockSources: [...this.settings.unblockSources], gameProfiles: this.settings.gameProfiles?.map(profile => ({ ...profile })) },
    };
  }

  /** 返回刷新后的快照，调用方可以直接喂给 setState。 */
  updateSettings(patch: Partial<PlayerSettings>): PlayerSnapshot {
    this.settings = sanitizeSettings({ ...this.settings, ...patch });
    writeSettings(browserStorage(), this.settings);
    for (const effect of settingsEffectsFor(patch)) void this.settingsEffects[effect]();
    this.viewport.syncView(true, this.render());
    this.publish();
    return this.snapshot();
  }

  subscribe(listener: (snapshot: PlayerSnapshot) => void): () => void {
    this.subscribers.add(listener);
    listener(this.snapshot());
    return () => { this.subscribers.delete(listener); };
  }
  private publish(): void {
    if (!this.subscribers.size) return;
    const snapshot = this.snapshot(), encoded = JSON.stringify(snapshot);
    if (encoded === this.lastPublished) return;
    this.lastPublished = encoded;
    for (const listener of this.subscribers) listener(snapshot);
  }
  selectGameProfile(id: string): void {
    const profile = this.settings.gameProfiles.find(item => item.id === id) ?? null;
    void this.gameProfile.select(profile).finally(() => this.publish());
    this.publish();
  }
  pauseDownloads(paused: boolean): void { this.download.setPaused(paused); this.publish(); }

  async checkCompatibility(force = false): Promise<void> {
    const epoch = this.recovery.epoch;
    if (!this.loaded || !this.viewport.view || this.capabilityPage === epoch || (!force && Date.now() - this.compatibility.checkedAt < 30000)) return;
    this.capabilityPage = epoch;
    const view = this.viewport.view;
    try {
      const value = await tryEvaluateInPlayer(CAPABILITIES_SCRIPT) as PlayerCapabilities | null;
      if (view !== this.viewport.view || epoch !== this.recovery.epoch) return;
      if (!value || typeof value.playback !== "boolean" || typeof value.queue !== "boolean"
        || typeof value.quality !== "boolean" || typeof value.download !== "boolean"
        || (value.together !== null && typeof value.together !== "boolean")) {
        this.capabilityCandidate = "";
        this.compatibility = { ...this.compatibility, status: "网页能力尚未就绪，稍后自动复查", checkedAt: Date.now() - 25000 };
        return;
      }
      const signature = JSON.stringify(value);
      if (Object.values(value).includes(false) && this.capabilityCandidate !== signature) {
        this.capabilityCandidate = signature;
        this.compatibility = { ...this.compatibility, status: "部分网页能力未就绪，正在复查", checkedAt: Date.now() - 25000 };
        return;
      }
      const wasUnavailable = this.compatibility.capabilities?.playback === false;
      this.capabilityCandidate = signature;
      this.compatibility = { capabilities: value, status: Object.values(value).includes(false)
        ? "部分功能与当前网页不兼容，已暂停对应功能；可重新检测或复制诊断报告"
        : value.together == null ? "基础网页能力可用，一起听模块等待初始化" : "网页能力检测通过", checkedAt: Date.now() };
      this.quality.setEnabled(value.quality);
      this.together.setEnabled(value.together !== false);
      this.download.setEnabled(value.download);
      this.webPreload.setEnabled(value.playback && value.queue);
      this.mpris.setEnabled(value.playback);
      if (!value.playback) this.stopExternalPlayback(false);
      else if (wasUnavailable) this.applyPlaybackBackend();
    } catch {
      if (view === this.viewport.view && epoch === this.recovery.epoch) this.compatibility = { ...this.compatibility, status: "网页连接暂时不可用，将自动复查", checkedAt: Date.now() - 20000 };
    } finally {
      if (this.capabilityPage === epoch) this.capabilityPage = null;
      if (epoch === this.recovery.epoch) this.publish();
    }
  }

  reconnectMpris(): void {
    this.mpris.reconnect();
  }

  reconnectMpd(): void {
    this.mpd.reconnect();
  }

  checkUnblock(): void {
    void this.unblock.check();
  }

  setQuality(value: number): void {
    this.quality.setQuality(value);
  }

  startTogether(): void {
    // 建房要用当前正在播的这首歌，先把播放器展开，不然用户看不到房间建在哪。
    this.open();
    this.together.start();
  }

  joinTogether(code: string): void {
    // 进房后页面会切到房间队列，展开播放器才能看到同步效果。
    this.open();
    this.together.join(code);
  }

  leaveTogether(): void {
    this.together.leave();
  }

  setTogetherIdentityVariant(variant: IdentityVariant): void {
    this.together.setIdentityVariant(variant);
  }

  downloadCurrentSong(): void {
    void this.download.download();
  }

  downloadPlayingList(): void {
    this.open();
    void this.download.downloadPlayingList();
  }

  cancelDownload(id: string): void { void this.download.cancelTask(id); }
  retryDownload(id: string): void { this.download.retryTask(id); }
  retryFailedDownloads(): void { this.download.retryFailed(); }
  clearFinishedDownloads(): void { this.download.clearFinished(); }
  startSleepTimer(value: number | "track"): void { void this.sleep.start(value).catch(error => { this.status = errorText(error); }); }
  cancelSleepTimer(): void {
    void this.sleep.cancel().catch(error => { this.status = errorText(error); });
  }
  async diagnose(): Promise<string> { return collectDiagnostics(this.snapshot()); }
  repairPlayback(): void {
    this.mpris.reconnect();
    this.playback.reconnect();
  }

  /** 歌曲面板直接读取当前播放后端，Web 播放不依赖 MPRIS 或 Linux。 */
  async readPlaybackState(): Promise<TrackState | null> {
    if (this.shuttingDown || !this.loaded || !this.viewport.view) return null;
    const view = this.viewport.view;
    const epoch = this.recovery.epoch;
    const backend = this.settings.playbackBackend;
    const state = await this.playback.readState("page");
    return !this.shuttingDown && this.viewport.view === view && epoch === this.recovery.epoch && this.loaded && this.settings.playbackBackend === backend ? state : null;
  }

  async controlPlayback(command: Command, trackId?: string): Promise<boolean> {
    if (trackId) {
      const current = await this.readPlaybackState();
      if (current?.trackId !== trackId) return false;
    }
    return this.performCommand(command, trackId);
  }

  async readSongLyrics(trackId: string): Promise<SongLyrics | null> {
    if (this.shuttingDown || !this.loaded || !this.viewport.view) return null;
    const view = this.viewport.view;
    const epoch = this.recovery.epoch;
    const result = await tryEvaluateInPlayer(songLyricsScript(trackId), { awaitPromise: true }) as {
      original: string; translated: string; instrumental: boolean;
    } | null;
    if (this.shuttingDown || this.viewport.view !== view || epoch !== this.recovery.epoch || !this.loaded || !result) return null;
    return { lines: parseLyrics(result.original, result.translated), text: result.original.replace(/\[[^\]]*\]/g, "").trim(),
      instrumental: result.instrumental === true };
  }

  private async performCommand(command: Command, trackId?: string): Promise<boolean> {
    if (this.shuttingDown || !this.loaded) return false;
    return this.playback.command(command, trackId);
  }

  open(): string {
    this.boot();
    this.recoveryFailed = false;
    this.yieldedForSteamPage = false;
    this.pendingOpen = true;
    const popup = findMainPopup();
    if (popup == null || popup.window.document.hidden === true) {
      this.viewport.viewNeedsReattach = true;
      this.status = "Steam 主窗口还没准备好，出来之后会自动打开";
      return this.status;
    }
    return this.openOn(popup.window);
  }

  collapse(): string {
    return this.collapseTo(this.settings.keepAliveWhenCollapsed ? "已收起，播放器仍在后台" : "已收起。收起会把页面藏起来，切歌可能停");
  }

  private collapseTo(status: string): string {
    if (this.viewport.view == null && this.mode === "closed") return this.status;
    this.pendingOpen = false;
    this.mode = "collapsed";
    this.status = status;
    this.viewport.syncView(true, this.render());
    return this.status;
  }

  private syncSteamPage(shown: boolean): void {
    const action = steamPageTransition(this.steamPageShown, shown, this.mode, this.yieldedForSteamPage);
    this.steamPageShown = shown;
    if (action === "none") return;
    if (action === "yield") {
      this.yieldedForSteamPage = true;
      this.collapseTo("Steam 打开了自己的网页，网易云让出画面，音乐继续");
      return;
    }
    this.open();
  }

  close(): string {
    this.gameProfile.reset();
    if (this.viewport.fullscreen) this.viewport.setFullscreen(false);
    this.pendingOpen = false;
    this.mode = "closed";
    this.status = "已关闭";
    this.recovery.persist(true);
    void this.sleep.cancel().catch(() => {});
    // 关掉播放器要连外部音频一起停：换父窗口时音乐仍需继续。
    this.stopExternalPlayback();
    this.destroyView();
    this.recovery.replace(null);
    this.viewport.forceThrottle(false);
    this.render();
    return this.status;
  }

  reload(): string {
    if (this.viewport.view == null) return this.open();
    this.recovery.invalidate();
    this.loaded = false;
    this.initializationReloaded = false;
    this.status = "正在刷新";
    try {
      if (typeof this.viewport.view.Reload === "function") this.viewport.view.Reload();
      else this.viewport.view.LoadURL?.(PLAYER_URL);
    } catch (error) {
      this.status = `刷新失败：${errorText(error)}`;
    }
    this.render();
    return this.status;
  }

  private openOn(win: SteamWindow): string {
    if (this.shuttingDown) return this.status;
    this.pendingOpen = false;
    const alreadyShowing = this.mode === "expanded" && this.loaded && this.viewport.view != null;
    this.mode = "expanded";
    if (!alreadyShowing) this.status = "正在打开网页播放器";
    try {
      this.ensureChrome(win);
      this.ensureView(win, findMainPopup());
      this.viewport.syncView(true, this.render());
      this.viewport.focusView();
    } catch (error) {
      this.status = errorText(error);
      console.error("[NEMusic]", error);
    }
    return this.status;
  }

  private tick = (): void => {
    if (this.shuttingDown) return;
    try {
      const popup = findMainPopup();
      const desktopAvailable = popup != null && popup.window.document.hidden !== true;
      if (!desktopAvailable) {
        this.viewport.viewNeedsReattach = true;
        this.steamPageShown = null;
      }
      if (desktopAvailable) this.ensureChrome(popup.window);
      if (this.pendingOpen && desktopAvailable) {
        this.openOn(popup.window);
        return;
      }
      if (this.mode !== "closed" && desktopAvailable) {
        this.ensureView(popup.window, popup);
      }
      this.fullscreenButton.refresh(this.viewport.setFullscreen);
      if (this.loaded && this.viewport.view) void this.recovery.capture();
      void this.checkCompatibility();
      if (!desktopAvailable) {
        if (this.mode !== "closed") this.viewport.refreshThrottle();
        return;
      }
      this.viewport.syncView(false, this.render());
      this.syncSteamPage(steamPageVisible(popup.window.document, this.steamPageSelectors));
    } catch (error) {
      this.status = errorText(error);
      console.error("[NEMusic]", error);
    } finally {
      this.publish();
    }
  };

  private ensureChrome(win: SteamWindow): void {
    if (win.document?.body == null) return;
    this.chrome.mount(win.document, {
      onOpen: () => this.open(),
      onSettings: () => this.steamSettings?.open(win),
      onNavigateAway: () => {
        if (this.mode === "expanded") this.collapse();
      },
      onClose: () => this.close(),
    }, this.libraryClasses, this.selectedNavClass);
    this.windowEvents.bind(win);
  }

  private onResize = (): void => {
    this.chrome.invalidateHeader();
    this.viewport.syncView(false, this.render());
  };

  private onVisibilityChange = (): void => {
    if (this.windowEvents.hidden) {
      this.viewport.viewNeedsReattach = true;
      return;
    }
    this.viewport.reattachView();
  };

  private readonly windowEvents = new PlayerWindowEvents(this.onResize, this.onVisibilityChange);

  private ensureView(win: SteamWindow, popup: SteamPopup | null): void {
    const client = win.SteamClient?.BrowserView?.Create != null ? win.SteamClient : sharedSteamClient();
    const id = browserId(win.SteamClient) ?? browserId(client);
    if (client?.BrowserView?.Create == null || id == null) {
      throw new Error("这个 Steam 没有可用的 BrowserView 嵌不进去。可能 Steam 更新了什么，请去 Github 查看是否有更新或反馈");
    }
    if (this.viewport.view != null && this.viewport.parentId === id) {
      if (this.viewport.needsBinding(win, popup)) {
        this.viewport.bind(this.viewport.view, win, popup, client, id);
        this.chrome.invalidateHeader();
        this.viewport.reattachView();
      }
      return;
    }
    if (this.viewCreation != null || this.recoveryFailed) return;
    const previous = this.viewport.view;
    const previousClient = sharedSteamClient() ?? this.viewport.client;
    const fallback = this.recovery.snapshot;
    this.destroyView(false);
    const epoch = this.viewEpoch;
    this.status = "正在接回原播放器";
    const creation = this.createView(win, popup, client, id, previous, previousClient, fallback, epoch)
      .catch(error => {
        if (this.viewEpoch !== epoch) return;
        this.recoveryFailed = true;
        this.status = `播放器恢复失败：${errorText(error)}`;
        this.render();
        console.error("[NEMusic] player recovery", error);
      }).finally(() => {
        if (this.viewCreation === creation) this.viewCreation = null;
      });
    this.viewCreation = creation;
  }

  private async createView(
    win: SteamWindow,
    popup: SteamPopup | null,
    client: SteamClient,
    id: number,
    previous: BrowserView | null,
    previousClient: SteamClient | null,
    fallback: PlayerRecoverySnapshot | null,
    epoch: number,
  ): Promise<void> {
    let snapshot: PlayerRecoverySnapshot | null;
    let nativeDestroyed = false;
    const destroyPrevious = () => {
      if (previous == null || nativeDestroyed) return;
      nativeDestroyed = true;
      try {
        previousClient?.BrowserView?.Destroy?.(previous);
      } catch (error) {
        console.warn("[NEMusic] old view destroy failed", error);
      }
    };
    try {
      snapshot = await retirePlayerTargets(destroyPrevious) ?? fallback;
    } finally {
      destroyPrevious();
    }
    if (this.viewEpoch !== epoch || this.mode === "closed" || win.closed) return;
    const viewId = nextViewId++;
    await preparePlayerTarget(`${Date.now().toString(36)}-${viewId}`);
    if (this.viewEpoch !== epoch || win.closed) return;
    const created = client.BrowserView.Create({
      parentPopupBrowserID: id,
      strInitialURL: PLAYER_URL,
      strName: `${VIEW_NAME}-${viewId}`,
      strUserAgentIdentifier: "Valve Steam Client",
      strUserAgentOverride: PLAYER_USER_AGENT,
      bOnlyAllowTrustedPopups: false,
      bPreventCloseFromJavascript: true,
    });
    if (created == null) throw new Error("BrowserView.Create 没有返回画面");
    try {
      created.SetVisible(false);
      created.SetWindowStackingOrder?.(BROWSER_VIEW_STACK_TOP);
    } catch (error) {
      console.warn("[NEMusic] initial view setup failed", error);
    }
    this.viewport.bind(created, win, popup, client, id);
    this.loaded = false;
    this.initializationReloaded = false;
    this.recovery.replace(snapshot);
    this.status = "正在打开网页播放器";
    created.on?.("finished-request", url => {
      if (this.viewport.view === created) this.onFinishedRequest(url);
    });
    created.on?.("load-error", (code, url, description) => {
      if (this.viewport.view === created) this.onLoadError(code, url, description);
    });
    created.on?.("before-close", () => {
      if (this.viewport.view === created) this.onViewClosed();
    });
    if (!this.viewport.viewNeedsReattach) this.viewport.syncView(true, this.render());
    if (this.mode === "expanded") this.viewport.focusView();
  }

  private enableViewBridges(): void {
    this.compatibility = { capabilities: null, status: "正在检测网页兼容性", checkedAt: 0 };
    this.capabilityCandidate = "";
    void tryEvaluateInPlayer(FM_MODE_WATCH_SCRIPT).catch(error => console.warn("[NEMusic] FM mode", error));
    this.viewBridges.setEnabled(true);
    this.applyPlaybackBackend();
    this.applyAppearance();
  }

  private onFinishedRequest = (url: unknown): void => {
    if (this.loaded) return;
    if (typeof url === "string" && url !== "" && !isPlayerDocument(url)) return;
    this.loaded = true;
    this.recovery.beginPage();
    this.headerButtons.setEnabled(true);
    const view = this.viewport.view;
    this.status = "等待网易云页面初始化";
    void this.restoreView(view, this.recovery.epoch);
    this.render();
  };

  private async restoreView(view: BrowserView | null, epoch: number): Promise<void> {
    // 刷新后的文档会复用同一个 BrowserView，旧文档的异步结果必须作废。
    const current = () => this.viewport.view === view && this.recovery.epoch === epoch;
    let pageReady = false;
    try {
      pageReady = await tryEvaluateInPlayer(PLAYER_READY_SCRIPT, { awaitPromise: true }) === true;
      if (!current()) return;
      if (!pageReady) {
        if (!this.initializationReloaded && view != null) {
          this.initializationReloaded = true;
          this.loaded = false;
          this.status = "网易云页面未完成初始化，正在重新加载";
          if (typeof view.Reload === "function") view.Reload();
          else view.LoadURL?.(PLAYER_URL);
          return;
        }
        throw new Error("网易云页面初始化失败，请点击刷新重试");
      }
      this.applyAppearance();
      await this.unblock.installPageHook();
      if (!current()) return;
      const restored = await this.recovery.restore();
      if (!current()) return;
      this.status = restored ? "已接回原歌曲、播放队列和进度" : "网页播放器已加载。登录只保存在 Steam 里";
    } catch (error) {
      if (current()) this.status = `原播放状态恢复失败：${errorText(error)}`;
    } finally {
      if (current()) {
        if (pageReady) {
          this.recovery.finishPage();
          this.enableViewBridges();
        }
        this.render();
      }
    }
  }

  private onLoadError = (code: unknown, url: unknown, description: unknown): void => {
    console.warn("[NEMusic] load-error", code, url, description);
    if (this.loaded) return;
    if (typeof url === "string" && url !== "" && !isPlayerDocument(url)) return;
    this.status = "页面加载失败，可以点刷新";
    this.render();
  };

  private onViewClosed = (): void => {
    if (this.destroying) return;
    this.recovery.invalidate();
    const parentClosed = this.viewport.owner?.closed === true && this.booted;
    this.viewport.detach();
    if (this.viewport.fullscreen) this.viewport.setFullscreen(false);
    this.headerButtons.setEnabled(false);
    this.viewBridges.setEnabled(false);
    if (!parentClosed) this.stopExternalPlayback();
    releasePlayerSession();
    this.loaded = false;
    this.pendingOpen = parentClosed;
    if (!parentClosed) this.mode = "closed";
    this.status = parentClosed ? "等待 Steam 桌面窗口恢复，保留原播放状态" : "播放器窗口被关掉了";
    this.viewport.forceThrottle(false);
    this.render();
  };

  toggleFromNav(): string {
    return this.open();
  }

  private render(): Bounds | null {
    const bounds = this.chrome.render({
      mode: this.mode,
      status: this.status,
      keepAlive: this.settings.keepAliveWhenCollapsed,
      fullscreen: this.mode === "expanded" && this.viewport.fullscreen,
    });
    if (bounds != null) this.viewport.applyBounds(bounds, false);
    return bounds;
  }

  private applyPlaybackBackend(): void {
    this.playback.apply();
  }

  private applyAppearance(): void {
    void tryEvaluateInPlayer(appearanceScript(this.settings), { awaitPromise: true }).catch(error => {
      console.warn("[NEMusic] appearance", error);
    });
  }

  /** 播放器没了就得把音频还给页面，并让 MPRIS 回到直接读页面状态。 */
  private stopExternalPlayback(restoreWeb = true): void {
    this.playback.stop(restoreWeb);
  }

  private destroyView(destroyNative = true): void {
    this.viewEpoch++;
    this.recovery.invalidate();
    const view = this.viewport.view;
    const client = sharedSteamClient() ?? this.viewport.client ?? this.viewport.owner?.SteamClient;
    this.destroying = true;
    this.viewport.detach();
    this.headerButtons.setEnabled(false);
    this.viewBridges.setEnabled(false);
    releasePlayerSession();
    this.loaded = false;
    try {
      if (view == null || !destroyNative) return;
      try {
        view.SetVisible(false);
      } catch {
        /* already gone */
      }
      try {
        client?.BrowserView?.Destroy?.(view);
      } catch (error) {
        console.warn("[NEMusic] destroy failed", error);
      }
    } finally {
      this.destroying = false;
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

let singleton: PlayerController | null = null;

export function getPlayer(steamSettings?: SteamSettingsStatus): PlayerController {
  singleton ??= new PlayerController(steamSettings);
  return singleton;
}

export function shutdownPlayer(): void {
  singleton?.shutdown();
  singleton = null;
}
