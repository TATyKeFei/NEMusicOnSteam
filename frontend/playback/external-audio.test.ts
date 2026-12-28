import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createContext, runInContext } from "node:vm";
import type { TrackState } from "../mpris/mpris.ts";
import * as audioScripts from "./external-audio-player.ts";
import { ExternalAudioBridge } from "./external-audio.ts";
import type { AudioRuntime } from "./audio-runtime.ts";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

type PageScripts = {
  mute: string;
  sync: (playing: boolean, allowPause: boolean, holdWeb?: boolean) => string;
  unmute: (resume: boolean) => string;
  controls: string;
};

type Payload = Record<string, unknown>;

const isMute = (expression: string) => expression.includes("bridge.playHook");
const isSync = (expression: string) => expression.includes("bridge.paused.delete(howl)");
const isUnmute = (expression: string) => expression.includes("entry[0].volume");
const isSnapshot = (expression: string) => expression === "snapshot";

const downloadTrack = { url: "https://audio.example/a.mp3", name: "歌名", artist: "歌手", album: "专辑", cover: "" };

const webPlaying: TrackState = {
  active: true,
  playbackStatus: "Playing",
  title: "歌名",
  artist: "歌手",
  lyrics: "",
  album: "专辑",
  artUrl: "",
  trackId: "t1",
  duration: 100,
  position: 10,
  canSeek: true,
  canGoNext: true,
  canGoPrevious: true,
  volume: 1,
  loopStatus: "None",
  shuffle: false,
  rate: 1,
};

describe("downloaded audio preference", () => {
  it("loads a manifest reference without requesting an online audio URL", async () => {
    const p = setup({ local: true, localAvailable: true, resolver: true, web: { ...webPlaying, trackId: "123" } });
    p.bridge.setEnabled(true); await flush();
    assert.equal(p.loads[0]?.url, "local:123");
    assert.deepEqual(p.loads[0]?.localTrack, { songId: 123, quality: 1, directory: "/music" });
    assert.equal(p.evaluations.includes("download"), false);
    p.bridge.setEnabled(false); await flush();
  });
  it("uses the online resolver when the file is missing and leaves MPD on network sources", async () => {
    for (const mpd of [false, true]) {
      const p = setup({ local: true, localAvailable: mpd, resolver: true, mpd, web: { ...webPlaying, trackId: "123" } });
      p.bridge.setEnabled(true); await flush();
      assert.equal(p.loads[0]?.url, downloadTrack.url); assert.equal(p.evaluations.includes("download"), true);
      assert.equal(p.loads[0]?.localTrack, undefined);
      p.bridge.setEnabled(false); await flush();
    }
  });
});

function setup(options: { web?: TrackState | null; mpv?: Payload; resolver?: boolean; alternate?: boolean; mpd?: boolean; configurationError?: string; crossfade?: boolean; transitionMode?: "none" | "auto" | "crossfade"; crossfadeSeconds?: number; preloadNext?: boolean; stopAfterTrack?: boolean; local?: boolean; localAvailable?: boolean } = {}) {
  const evaluations: string[] = [];
  const loads: Payload[] = [];
  const preparations: Payload[] = [];
  const webCommands: string[] = [];
  const posts: string[] = [];
  const volumeCommands: number[] = [];
  const positionCommands: number[] = [];
  const loopCommands: string[] = [];
  const order: string[] = [];
  const requests: { url: string; signal?: AbortSignal; keepalive?: boolean }[] = [];
  let interval: () => void = () => {};
  let endpointGate: Promise<void> | null = null;
  let evaluationGate: { expression: string; promise: Promise<void> } | null = null;
  let requestGate: { path: string; promise: Promise<void> } | null = null;
  let commandGate: Promise<void> | null = null;
  let nextGate: Promise<void> | null = null;
  let playbackListener: ((state: TrackState) => void) | null = null;
  let candidate = { eligible: true, from: "t1", song: { id: 2, name: "next", artist: "artist", duration: 100 } };
  let web: TrackState | null = options.web === undefined ? { ...webPlaying } : options.web;
  let mpv: Payload = { active: false, playbackStatus: "Stopped", ...(options.mpv ?? {}) };

  const evaluate = async (expression: string) => {
    evaluations.push(expression);
    if (evaluationGate?.expression === expression) await evaluationGate.promise;
    if (isSnapshot(expression)) return web;
    if (expression === "crossfade-queue") return candidate;
    if (expression.startsWith("adopt:")) return true;
    if (expression.startsWith("clock:")) {
      const [, , position, isPlaying] = expression.split(":");
      if (web) web = { ...web, position: Number(position), playbackStatus: isPlaying === "true" ? "Playing" : "Paused" };
      return true;
    }
    if (expression === "download") return downloadTrack;
    if (expression.includes("splice")) return { actions: [] };
    return true;
  };
  const fetch = async (url: string, init?: { body?: string; signal?: AbortSignal; keepalive?: boolean }) => {
    requests.push({ url, signal: init?.signal, keepalive: init?.keepalive });
    if (requestGate && url.endsWith(requestGate.path)) await requestGate.promise;
    if (url.endsWith("/configure")) {
      order.push("configure");
      return { ok: !options.configurationError, json: async () => ({ error: options.configurationError }) };
    }
    if (url.endsWith("/state")) return { ok: true, json: async () => mpv };
    if (url.endsWith("/local-track")) return { ok: true, json: async () => ({ available: options.localAvailable === true }) };
    if (url.endsWith("/load")) {
      const body = JSON.parse(init!.body!);
      loads.push(body);
      if (options.crossfade || options.preloadNext) mpv = { ...body, active: true, playbackStatus: body.autoplay ? "Playing" : "Paused", pcm: body.crossfade !== "off" || body.preloadNext };
      return { ok: true, json: async () => ({}) };
    }
    if (url.endsWith("/prepare")) {
      preparations.push(JSON.parse(init!.body!));
      return { ok: true, json: async () => ({ accepted: true }) };
    }
    if (url.endsWith("/command")) {
      const body = JSON.parse(init!.body!);
      posts.push(body.action);
      order.push(`mpv:${body.action}`);
      if (body.action === "volume") volumeCommands.push(body.value);
      if (body.action === "loop") loopCommands.push(body.value);
      if (body.action === "setposition" || body.action === "seek") positionCommands.push(body.value);
      return { ok: true, json: async () => ({ handled: true }) };
    }
    if (url.endsWith("/shutdown")) {
      posts.push("shutdown");
      return { ok: true, json: async () => ({}) };
    }
    return { ok: true, json: async () => ({}) };
  };

  const runtime: AudioRuntime = {
    isLinux: () => true,
    setInterval(callback) { interval = callback; return 1; },
    clearInterval() {},
    fetch: fetch as unknown as AudioRuntime["fetch"],
    evaluate,
    listen: listener => {
      playbackListener = listener;
      return () => { playbackListener = null; };
    },
    snapshot: () => evaluate("snapshot") as ReturnType<AudioRuntime["snapshot"]>,
    queue: () => evaluate("crossfade-queue") as ReturnType<AudioRuntime["queue"]>,
    download: () => evaluate("download") as ReturnType<AudioRuntime["download"]>,
    adopt: (from, to) => evaluate("adopt:" + from + ":" + to),
    clock: (id, position, playing) => evaluate(["clock", id, position, playing].join(":")),
  };

  const bridge = new ExternalAudioBridge({
    name: options.mpd ? "MPD" : "mpv",
    localDownloads: () => ({ enabled: options.local === true, directory: "/music" }),
    ...(options.mpd ? { configuration: () => ({ host: "music.local", port: 6600, password: "", socket: "" }), supportsRate: false } : {}),
    endpoint: async () => { await endpointGate; return "http://localhost|test-token"; },
    quality: () => 1,
    stopAfterTrack: () => options.stopAfterTrack === true,
    ...(options.transitionMode ? { transitionMode: () => options.transitionMode } : {}),
    ...(options.crossfadeSeconds ? { crossfadeSeconds: () => options.crossfadeSeconds } : {}),
    ...(options.crossfade || options.preloadNext ? {
      crossfade: () => options.crossfade ? "standard" : "off",
      preloadNext: () => options.preloadNext === true,
      resolveNextTrack: async () => {
        await nextGate;
        return { ...downloadTrack, source: "api" };
      },
    } : {}),
    ...(options.resolver ? {
      holdWebDuringResolution: () => true,
      resolveTrack: async () => {
        const track = await evaluate("download");
        return { ...(track as typeof downloadTrack), source: options.alternate ? "unblock" : "api" };
      },
    } : {}),
    commandWeb: async (command: { action: string }) => {
      webCommands.push(command.action);
      order.push(`web:${command.action}`);
      await commandGate;
      return true;
    },
  }, runtime);

  return {
    bridge,
    scripts,
    evaluations,
    loads,
    preparations,
    webCommands,
    posts,
    volumeCommands,
    positionCommands,
    loopCommands,
    order,
    requests,
    tick: () => interval(),
    holdEndpoint: (promise: Promise<void> | null) => { endpointGate = promise; },
    holdEvaluation: (expression: string, promise: Promise<void> | null) => {
      evaluationGate = promise ? { expression, promise } : null;
    },
    holdRequest: (path: string, promise: Promise<void> | null) => {
      requestGate = promise ? { path, promise } : null;
    },
    holdWebCommand: (promise: Promise<void> | null) => { commandGate = promise; },
    holdNext: (promise: Promise<void> | null) => { nextGate = promise; },
    setCandidate: (next: typeof candidate) => { candidate = next; },
    setWeb: (next: TrackState | null) => { web = next; },
    pushWeb: (next: TrackState) => { web = next; playbackListener?.(next); },
    setMpv: (next: Payload) => { mpv = next; },
    lastSync: () => evaluations.filter(isSync).at(-1) ?? "",
    lastUnmute: () => evaluations.filter(isUnmute).at(-1) ?? "",
  };
}

/** 网页里 Howler 的 html5 audio 是游离节点，DOM 里根本扫不到，所以桩要同时备着两条路。 */
const scripts: PageScripts = {
  mute: audioScripts.EXTERNAL_MUTE_SCRIPT,
  sync: audioScripts.externalSyncScript,
  unmute: audioScripts.externalUnmuteScript,
  controls: audioScripts.EXTERNAL_CONTROL_INSTALL_SCRIPT,
};

describe("single stream crossfade", () => {
  it("publishes backend changes and loads pushed tracks without a timer", async () => {
    const player = setup();
    player.bridge.setEnabled(true);
    await flush();
    const statuses: string[] = [];
    const unsubscribe = player.bridge.subscribe(() => statuses.push(player.bridge.snapshot().playbackStatus));
    player.setMpv({ ...webPlaying, playbackStatus: "Paused" });
    player.bridge.requestRefresh();
    await flush();
    assert.deepEqual(statuses, ["Paused"]);
    unsubscribe();
    player.pushWeb({ ...webPlaying, trackId: "t2" });
    await flush();
    assert.equal(player.loads.at(-1)?.trackId, "t2");
    assert.deepEqual(statuses, ["Paused"]);
    player.bridge.setEnabled(false);
    await flush();
  });

  it("keeps no-transition playback on the normal path until preloading is enabled", async () => {
    const player = setup({ transitionMode: "none", web: { ...webPlaying, position: 80 } });
    player.bridge.setEnabled(true);
    await flush();
    assert.equal(player.loads[0].crossfade, "off");
    assert.equal(player.loads[0].preloadNext, false);
    assert.equal(player.preparations.length, 0);
    player.bridge.setEnabled(false);
    await flush();
  });

  for (const change of ["next", "previous", "playlist", "ended"] as const) {
    it(`starts a different song at zero despite stale web progress after ${change}`, async () => {
      const player = setup({ preloadNext: true, transitionMode: "none", resolver: true, web: { ...webPlaying, position: 80 } });
      player.bridge.setEnabled(true);
      await flush();
      assert.equal(player.loads[0].position, 80);
      if (change === "ended") {
        player.setMpv({ ...webPlaying, position: 100, pcm: true, playbackStatus: "Stopped" });
        player.tick();
        await flush();
        assert.deepEqual(player.webCommands, ["next"]);
      } else if (change !== "playlist") {
        await player.bridge.command({ action: change });
      }
      const song = { ...webPlaying, trackId: "2", position: change === "ended" ? 100 : 80 };
      player.setWeb(song);
      player.tick();
      await flush();
      assert.equal(player.loads[1].position, 0);
      assert.equal(player.bridge.snapshot().position, 0);
      assert.ok(player.evaluations.includes("clock:2:0:true"));
      player.bridge.setEnabled(false);
      await flush();
    });
  }

  it("waits for the new track's clock before interpreting stale progress as a seek", async () => {
    const player = setup({ preloadNext: true, transitionMode: "none", web: { ...webPlaying, position: 80 } });
    player.bridge.setEnabled(true);
    await flush();
    const song = { ...webPlaying, trackId: "2" };
    player.setMpv({ ...song, pcm: true, position: 0.3, handoffId: "handoff", handoffFrom: "t1" });
    for (const position of [0, 98, 100, 0.3]) {
      player.setWeb({ ...song, position });
      player.tick();
      await flush();
    }
    assert.equal(player.loads.length, 1);
    assert.deepEqual(player.positionCommands, []);
    assert.equal(player.bridge.snapshot().position, 0.3);
    player.setWeb({ ...song, position: 20 });
    player.tick();
    await flush();
    assert.deepEqual(player.positionCommands, [20_000_000]);
    player.bridge.setEnabled(false);
    await flush();
  });

  it("preserves the position when reloading the same PCM track after a helper restart", async () => {
    const player = setup({ preloadNext: true, transitionMode: "none", web: { ...webPlaying, position: 75 } });
    player.bridge.setEnabled(true);
    await flush();
    player.setMpv({ active: false, playbackStatus: "Stopped", trackId: "" });
    player.tick();
    await flush();
    assert.deepEqual(player.loads.map(load => load.position), [75, 75]);
    player.bridge.setEnabled(false);
    await flush();
  });

  it("retries an interrupted PCM song once at its last position instead of advancing the queue", async () => {
    const player = setup({ preloadNext: true, transitionMode: "none", resolver: true, web: { ...webPlaying, position: 58 } });
    player.bridge.setEnabled(true);
    await flush();
    const interrupted = { ...webPlaying, pcm: true, position: 59, playbackStatus: "Stopped", playbackError: "音频提前中断" };
    player.setMpv(interrupted);
    player.tick();
    await flush();
    assert.deepEqual(player.loads.map(load => [load.trackId, load.position, load.autoplay]), [["t1", 58, true], ["t1", 59, true]]);
    player.tick();
    await flush();
    player.setMpv(interrupted);
    player.tick();
    await flush();
    assert.deepEqual(player.webCommands, []);
    assert.equal(player.loads.length, 2);
    assert.match(player.bridge.getStatus(), /音频提前中断/);
    player.setMpv({ active: false, playbackStatus: "Stopped" });
    player.setWeb({ ...webPlaying, position: 59 });
    player.tick();
    await flush();
    assert.equal(player.loads.length, 2);
    player.bridge.setEnabled(false);
    await flush();
  });

  it("cancels a pending PCM recovery when the user pauses", async () => {
    const player = setup({ preloadNext: true, transitionMode: "none", resolver: true });
    player.bridge.setEnabled(true);
    await flush();
    const gate = deferred();
    player.holdEvaluation("download", gate.promise);
    player.setMpv({ ...webPlaying, pcm: true, playbackStatus: "Stopped", playbackError: "连接中断" });
    player.tick();
    await flush();
    assert.equal(player.evaluations.filter(item => item === "download").length, 2);
    await player.bridge.command({ action: "pause" });
    gate.resolve();
    await flush();
    assert.equal(player.loads.length, 1);
    assert.deepEqual(player.webCommands, []);
    player.bridge.setEnabled(false);
    await flush();
  });

  it("still advances normally when only the next decoder failed", async () => {
    const player = setup({ preloadNext: true, transitionMode: "none", web: { ...webPlaying, position: 99 } });
    player.bridge.setEnabled(true);
    await flush();
    player.setMpv({ ...webPlaying, pcm: true, position: 100, playbackStatus: "Stopped", error: "下一首无法解码" });
    player.tick();
    await flush();
    assert.deepEqual(player.webCommands, ["next"]);
    assert.equal(player.loads.length, 1);
    player.bridge.setEnabled(false);
    await flush();
  });

  it("does not advance twice when a manual next coincides with PCM EOF", async () => {
    const player = setup({ preloadNext: true, transitionMode: "none", web: { ...webPlaying, position: 99 } });
    player.bridge.setEnabled(true);
    await flush();
    await player.bridge.command({ action: "next" });
    player.setMpv({ ...webPlaying, pcm: true, position: 100, playbackStatus: "Stopped" });
    player.tick();
    await flush();
    assert.deepEqual(player.webCommands, ["next"]);
    player.bridge.setEnabled(false);
    await flush();
  });

  it("preloads early enough for a 12-second fade at high playback speed", async () => {
    const player = setup({ crossfade: true, transitionMode: "crossfade", crossfadeSeconds: 12,
      web: { ...webPlaying, position: 45, rate: 4 } });
    player.bridge.setEnabled(true);
    await flush();
    player.setMpv({ ...webPlaying, position: 45, rate: 4, pcm: true });
    player.tick();
    await flush();
    await flush();
    assert.equal(player.preparations.filter(item => item.url).length, 1);
    player.bridge.setEnabled(false);
    await flush();
  });

  it("synchronizes progress and the play icon after holding native audio paused on every tick", async () => {
    const player = setup({ crossfade: true });
    player.bridge.setEnabled(true);
    await flush();
    for (const [position, playbackStatus] of [[11, "Playing"], [11.5, "Playing"], [11.5, "Paused"], [11.5, "Playing"]] as const) {
      const start = player.evaluations.length;
      player.setMpv({ ...webPlaying, pcm: true, position, playbackStatus });
      player.tick();
      await flush();
      const evaluations = player.evaluations.slice(start);
      const clock = `clock:t1:${position}:${playbackStatus === "Playing"}`;
      assert.ok(evaluations.indexOf(clock) > evaluations.findIndex(isSync));
      assert.match(player.lastSync(), /if \(false\)/);
      assert.match(player.lastSync(), /else if \(true\)/);
      assert.equal(player.bridge.snapshot().position, position);
      assert.equal(player.bridge.snapshot().playbackStatus, playbackStatus);
    }
    assert.deepEqual(player.positionCommands, []);
    player.bridge.setEnabled(false);
    await flush();
  });

  for (const transitionMode of ["none", "auto", "crossfade"] as const) it(`preloads and adopts the next track without reloading in ${transitionMode} mode`, async () => {
    const player = setup({ crossfade: transitionMode !== "none", preloadNext: transitionMode === "none", crossfadeSeconds: 12,
      transitionMode, web: { ...webPlaying, position: 80 } });
    player.bridge.setEnabled(true);
    await flush();
    await flush();
    assert.equal(player.loads.length, 1);
    assert.equal(player.loads[0].crossfade, transitionMode === "none" ? "off" : "standard");
    assert.equal(player.loads[0].transitionMode, transitionMode);
    assert.equal(player.loads[0].duration, 100);
    assert.equal(player.preparations.filter(item => item.url).length, 1);
    assert.equal(player.preparations.find(item => item.url)?.transitionMode, transitionMode);
    assert.equal(player.preparations.find(item => item.url)?.crossfadeSeconds, 12);
    assert.equal(player.loads[0].crossfadeSeconds, 12);
    player.setMpv({ ...webPlaying, pcm: true, trackId: "2", position: 3.7, handoffId: "h1", handoffFrom: "t1" });
    player.tick();
    await flush();
    assert.equal(player.evaluations.filter(item => item === "adopt:t1:2").length, 1);
    assert.equal(player.loads.length, 1);
    player.tick();
    await flush();
    assert.equal(player.evaluations.filter(item => item === "adopt:t1:2").length, 1);
    player.setWeb({ ...webPlaying, trackId: "2", position: 0, playbackStatus: "Paused" });
    player.setCandidate({ eligible: true, from: "2", song: { id: 3, name: "third", artist: "artist", duration: 100 } });
    player.tick();
    await flush();
    assert.equal(player.loads.length, 1);
    assert.equal(player.bridge.snapshot().trackId, "2");
    assert.equal(player.positionCommands.length, 0);
    assert.ok(player.evaluations.includes("clock:2:3.7:true"));
    player.bridge.setEnabled(false);
    await flush();
  });

  it("cancels a slow next-track resolver when the queue changes", async () => {
    const gate = deferred();
    const player = setup({ crossfade: true, web: { ...webPlaying, position: 80 } });
    player.holdNext(gate.promise);
    player.bridge.setEnabled(true);
    await flush();
    player.setCandidate({ eligible: true, from: "t1", song: { id: 3, name: "replacement", artist: "artist", duration: 100 } });
    player.tick();
    await flush();
    gate.resolve();
    await flush();
    await flush();
    assert.deepEqual(player.preparations.filter(item => item.url).map(item => item.trackId), ["3"]);
    player.bridge.setEnabled(false);
    await flush();
  });

  it("keeps pause responsive while the next URL is still resolving", async () => {
    const gate = deferred();
    const player = setup({ crossfade: true, web: { ...webPlaying, position: 80 } });
    player.holdNext(gate.promise);
    player.bridge.setEnabled(true);
    await flush();
    assert.equal(await player.bridge.command({ action: "pause" }), true);
    assert.ok(player.posts.includes("pause"));
    player.bridge.setEnabled(false);
    gate.resolve();
    await flush();
    assert.equal(player.preparations.filter(item => item.url).length, 0);
  });

  it("treats a user seek separately from clock alignment", async () => {
    const player = setup({ crossfade: true, web: { ...webPlaying, position: 80 } });
    player.bridge.setEnabled(true);
    await flush();
    player.setWeb({ ...webPlaying, position: 20, playbackStatus: "Paused" });
    player.tick();
    await flush();
    assert.deepEqual(player.positionCommands, [20_000_000]);
    player.bridge.setEnabled(false);
    await flush();
  });

  for (const transitionMode of ["none", "auto", "crossfade"] as const) it(`disables ${transitionMode} transitions for unsupported queue modes`, async () => {
    const player = setup({ crossfade: transitionMode !== "none", preloadNext: true, transitionMode });
    player.setCandidate({ eligible: false, from: "t1", song: { id: 2, name: "next", artist: "artist", duration: 100 } });
    player.bridge.setEnabled(true);
    await flush();
    assert.equal(player.loads[0].crossfade, "off");
    assert.equal(player.loads[0].preloadNext, false);
    assert.equal(player.preparations.length, 0);
    player.bridge.setEnabled(false);
    await flush();
  });

  it("cancels a prepared candidate when the user seeks away from the tail", async () => {
    const player = setup({ crossfade: true, web: { ...webPlaying, position: 80 } });
    player.bridge.setEnabled(true);
    await flush();
    await flush();
    assert.equal(player.preparations.filter(item => item.url).length, 1);
    await player.bridge.command({ action: "setposition", value: 10_000_000 });
    player.setMpv({ ...webPlaying, position: 10, pcm: true, streamId: "after-seek" });
    player.setWeb({ ...webPlaying, position: 10, playbackStatus: "Paused" });
    player.tick();
    await flush();
    const cancellation = player.preparations.at(-1)!;
    assert.equal(cancellation.url, undefined);
    assert.equal(cancellation.streamId, "after-seek");
    player.bridge.setEnabled(false);
    await flush();
  });
});

function page() {
  class FakeControl {
    id: string;
    constructor(id: string) { this.id = id; }
    closest() { return this; }
  }
  type ClickEvent = { target: FakeControl; preventDefault(): void; stopPropagation(): void };
  const clickListeners = new Set<(event: ClickEvent) => void>();
  class FakeMedia {
    volume = 1;
    muted = false;
    paused = true;
    private listeners: Record<string, (() => void)[]> = {};
    play() {
      this.paused = false;
      return Promise.resolve("played");
    }
    pause() {
      this.paused = true;
    }
    addEventListener(type: string, listener: () => void) {
      (this.listeners[type] ??= []).push(listener);
    }
    fire(type: string) {
      for (const listener of this.listeners[type] ?? []) listener();
    }
  }
  const attached: FakeMedia[] = [];
  const context = createContext({
    console,
    HTMLMediaElement: FakeMedia,
    Element: FakeControl,
    document: {
      querySelectorAll: (selector: string) => (selector === "audio, video" ? attached.slice() : []),
      addEventListener(type: string, listener: (event: ClickEvent) => void) {
        if (type === "click") clickListeners.add(listener);
      },
      removeEventListener(type: string, listener: (event: ClickEvent) => void) {
        if (type === "click") clickListeners.delete(listener);
      },
    },
  });
  return {
    context,
    attached,
    FakeMedia,
    clickListenerCount: () => clickListeners.size,
    click(id: string, nativeAction: () => void = () => {}) {
      let prevented = false;
      let stopped = false;
      const event = {
        target: new FakeControl(id),
        preventDefault() { prevented = true; },
        stopPropagation() { stopped = true; },
      };
      for (const listener of clickListeners) listener(event);
      if (!prevented && !stopped) nativeAction();
      return { prevented, stopped };
    },
    run: (expression: string) => runInContext(expression, context),
    withHowler(howls: unknown[]) {
      Object.assign(context, { Howler: { _howls: howls, _html5AudioPool: [] } });
    },
    withPcmClock(trackId: string, position: number, trialStart = 0) {
      const playing = { resourceTrackId: trackId, playingState: 2, freeTrialInfo: { start: trialStart } };
      const store = { getState: () => ({ playing }), dispatch: (action: { payload: Record<string, unknown> }) => Object.assign(playing, action.payload) };
      Object.assign(context, {
        __NEMusicOnSteamPlayerStore: store,
        __NEMusicOnSteamPcmUi: { store, trackId, position, trialStart },
      });
      return playing;
    },
  };
}

function fakeHowl(node: { paused: boolean }, ended = false) {
  const sounds = [{ _node: node, _ended: ended, _paused: false }];
  return {
    _state: "loaded",
    _sounds: sounds,
    plays: 0,
    pauses: 0,
    position: 0,
    seeks: [] as number[],
    playedPositions: [] as number[],
    playing() {
      return sounds.some((sound) => !sound._paused);
    },
    play() {
      this.plays++;
      this.playedPositions.push(this.position);
      for (const sound of sounds) sound._paused = false;
      node.paused = false;
    },
    pause() {
      this.pauses++;
      for (const sound of sounds) sound._paused = true;
      node.paused = true;
    },
    seek(position: number) {
      this.position = position;
      this.seeks.push(position);
      return this;
    },
  };
}

describe("external audio page scripts", () => {
  it("drops unloaded Howler nodes and paused howls while preserving the active nodes and pool", () => {
    const web = page();
    const stale = new web.FakeMedia(); stale.volume = 0.6;
    const current = new web.FakeMedia(); current.volume = 0.8;
    const pooled = new web.FakeMedia(); pooled.volume = 0.4;
    const oldHowl = fakeHowl(stale);
    web.withHowler([oldHowl]);
    web.run(scripts.mute); web.run(scripts.sync(false, true));
    web.withHowler([fakeHowl(current)]);
    web.context.poolNode = pooled;
    web.run("Howler._html5AudioPool.push(poolNode)");
    web.run(scripts.mute);
    assert.equal(web.run("__NEMusicOnSteamMpvMedia.saved.size"), 2);
    assert.equal(web.run("__NEMusicOnSteamMpvMedia.paused.size"), 0);
    for (let index = 0; index < 100; index++) {
      web.withHowler([fakeHowl(new web.FakeMedia())]);
      web.run(scripts.mute);
    }
    assert.equal(web.run("__NEMusicOnSteamMpvMedia.saved.size"), 1);
    web.withHowler([fakeHowl(stale)]); web.run(scripts.mute);
    web.run(scripts.unmute(false));
    assert.equal(stale.volume, 0.6);
    assert.equal(stale.muted, false);
    // 已离开播放器但仍由网页持有的节点，之后再次播放也能恢复原音量。
    current.play();
    assert.equal(current.volume, 0.8);
    assert.equal(current.muted, false);
  });

  it("restores the PCM clock before resuming native playback when the backend is disabled", () => {
    const web = page();
    const node = new web.FakeMedia();
    const howl = fakeHowl(node);
    web.withHowler([howl]);
    web.run(scripts.mute);
    web.run(scripts.sync(true, true, true));
    web.withPcmClock("1", 45);
    assert.equal(howl.playing(), false);
    web.run(scripts.unmute(true));
    assert.deepEqual(howl.seeks, [45]);
    assert.deepEqual(howl.playedPositions, [45]);
    assert.equal(node.muted, false);
    assert.equal(web.run("globalThis.__NEMusicOnSteamPcmUi"), undefined);
  });

  it("restores the PCM clock without resuming when playback is paused", () => {
    const web = page();
    const node = new web.FakeMedia();
    const howl = fakeHowl(node);
    web.withHowler([howl]);
    web.run(scripts.mute);
    web.run(scripts.sync(true, true, true));
    const playing = web.withPcmClock("1", 45, 30);
    web.run(scripts.unmute(false));
    assert.deepEqual(howl.seeks, [15]);
    assert.equal(howl.plays, 0);
    assert.equal(howl.playing(), false);
    assert.equal(playing.playingState, 1);
    assert.equal(web.run("globalThis.__NEMusicOnSteamPcmUi"), undefined);
  });

  it("restores the native clock when crossfade is switched off while keeping mpv enabled", () => {
    const web = page();
    const node = new web.FakeMedia();
    const howl = fakeHowl(node);
    web.withHowler([howl]);
    web.run(scripts.mute);
    web.run(scripts.sync(true, true, true));
    web.withPcmClock("1", 45);
    web.run(scripts.sync(true, true));
    assert.deepEqual(howl.seeks, [45]);
    assert.deepEqual(howl.playedPositions, [45]);
    assert.equal(node.muted, true);
    assert.equal(web.run("globalThis.__NEMusicOnSteamPcmUi"), undefined);
  });

  it("does not restore a stale PCM clock to a different song or store", () => {
    for (const stale of ["song", "store"]) {
      const web = page();
      const node = new web.FakeMedia();
      const howl = fakeHowl(node);
      web.withHowler([howl]);
      web.run(scripts.mute);
      web.run(scripts.sync(true, true, true));
      const playing = web.withPcmClock("1", 45);
      if (stale === "song") playing.resourceTrackId = "2";
      else web.run("globalThis.__NEMusicOnSteamPlayerStore = {}");
      web.run(scripts.unmute(true));
      assert.deepEqual(howl.seeks, []);
      assert.equal(web.run("globalThis.__NEMusicOnSteamPcmUi"), undefined);
    }
  });

  it("restores native pause and track controls when switching back to web playback", () => {
    const web = page();
    const node = new web.FakeMedia();
    node.paused = false;
    web.run(scripts.controls);
    assert.equal(web.click("btn_pc_minibar_play", () => node.pause()).prevented, true);
    assert.equal(node.paused, false);
    web.run(`globalThis.__NEMusicOnSteamMpvControls.allowAction = 'next';`);
    web.run(scripts.unmute(true));
    assert.equal(web.clickListenerCount(), 0);
    assert.equal(web.run("globalThis.__NEMusicOnSteamMpvControls.actions.length"), 0);
    assert.equal(web.run("globalThis.__NEMusicOnSteamMpvControls.allowAction"), "");
    assert.deepEqual(web.click("btn_pc_minibar_play", () => node.pause()), { prevented: false, stopped: false });
    assert.equal(node.paused, true);
    for (const id of ["btn_pc_next", "btn_pc_previous"]) {
      let nativeClicks = 0;
      web.click(id, () => { nativeClicks++; });
      assert.equal(nativeClicks, 1);
    }
  });

  it("reinstalls just one mpv click listener when the backend is re-enabled", () => {
    const web = page();
    for (let attempt = 0; attempt < 3; attempt++) {
      web.run(scripts.controls);
      web.run(scripts.controls);
      assert.equal(web.clickListenerCount(), 1);
      web.click("btn_pc_minibar_play");
      assert.equal(web.run("globalThis.__NEMusicOnSteamMpvControls.actions.length"), 1);
      web.run(scripts.unmute(false));
      assert.equal(web.clickListenerCount(), 0);
      assert.equal(web.run("globalThis.__NEMusicOnSteamMpvControls.actions.length"), 0);
    }
  });

  it("silences howler's detached audio without ever pausing it", () => {
    const web = page();
    const node = new web.FakeMedia();
    node.volume = 0.8;
    node.paused = false;
    web.withHowler([{ _sounds: [{ _node: node }] }]);
    web.run(scripts.mute);
    assert.equal(node.muted, true);
    assert.equal(node.volume, 0);
    // 页面必须继续"在播"：一旦 pause，它的 ended 就不会来，歌也不会自己往下走。
    assert.equal(node.paused, false);
    // Howler 再动音量也按回去，而第一次见到的音量留给恢复用。
    node.volume = 0.4;
    node.fire("volumechange");
    assert.equal(node.volume, 0);
    web.run(scripts.unmute(true));
    assert.equal(node.volume, 0.8);
    assert.equal(node.muted, false);
  });

  it("mutes detached and DOM nodes alike and blocks later plays", () => {
    const web = page();
    const detached = new web.FakeMedia();
    const attached = new web.FakeMedia();
    attached.volume = 0.5;
    web.attached.push(attached);
    web.withHowler([{ _sounds: [{ _node: detached }] }]);
    web.run(scripts.mute);
    assert.equal(detached.muted, true);
    assert.equal(attached.muted, true);
    // 静音之后 Howler 才拿出来的节点只能在 play() 里挡住，那是唯一不漏声音的位置。
    const fresh = new web.FakeMedia();
    fresh.play();
    assert.equal(fresh.muted, true);
    assert.equal(fresh.volume, 0);
    assert.equal(fresh.paused, false);
  });

  it("mirrors mpv's play state into the page through howler's API", () => {
    const web = page();
    const node = new web.FakeMedia();
    node.paused = false;
    const playing = fakeHowl(node);
    const ended = fakeHowl(node, true);
    web.withHowler([playing, ended]);
    web.run(scripts.mute);

    // mpv 暂停：页面也得停，否则它会静音播完整首再自动切歌，把暂停中的 mpv 拉起来。
    web.run(scripts.sync(false, true));
    assert.equal(playing.pauses, 1);
    // 切歌过渡期不许按停，页面停了新歌就进不来。
    web.run(scripts.sync(false, false));
    assert.equal(playing.pauses, 1);
    // mpv 在播：把页面接回去，但已经播完的 howl 不能被 play() 从头重放。
    web.run(scripts.sync(true, true));
    assert.equal(playing.plays, 1);
    assert.equal(ended.plays, 0);
    // 关后端而 mpv 正在播：被我们按停的声音要经 Howler API 接回来，音量也一并还回去。
    web.run(scripts.sync(false, true));
    assert.equal(playing.pauses, 2);
    web.run(scripts.unmute(true));
    assert.equal(playing.plays, 2);
    assert.equal(node.volume, 1);
    assert.equal(node.muted, false);
  });

  it("leaves the page stopped when mpv was paused at handoff", () => {
    const web = page();
    const node = new web.FakeMedia();
    node.paused = false;
    const howl = fakeHowl(node);
    web.withHowler([howl]);
    web.run(scripts.mute);
    web.run(scripts.sync(false, true));
    assert.equal(howl.pauses, 1);
    web.run(scripts.unmute(false));
    assert.equal(howl.plays, 0);
  });
});

describe("external audio bridge tick", () => {
  it("ignores a late play acknowledgement after a newer pause", async () => {
    const player = setup({ mpv: { ...webPlaying, playbackStatus: "Paused" } });
    player.bridge.setEnabled(true);
    await flush();
    const pending = deferred();
    player.holdRequest("/command", pending.promise);
    const play = player.bridge.command({ action: "play" });
    player.holdRequest("/command", null);
    await player.bridge.command({ action: "pause" });
    pending.resolve();
    await play;
    assert.equal(player.bridge.snapshot().playbackStatus, "Paused");
    player.bridge.setEnabled(false);
    await player.bridge.whenStopped();
  });

  it("keeps stop in effect when a previous next command completes late", async () => {
    const player = setup({ mpv: webPlaying });
    player.bridge.setEnabled(true);
    await flush();
    const pending = deferred();
    player.holdWebCommand(pending.promise);
    const next = player.bridge.command({ action: "next" });
    await flush();
    await player.bridge.command({ action: "stop" });
    pending.resolve();
    await next;
    player.setMpv({ active: false, playbackStatus: "Stopped" });
    player.tick();
    await flush();
    assert.equal(player.loads.length, 1);
    assert.equal(player.lastSync(), player.scripts.sync(false, true));
    player.bridge.setEnabled(false);
    await player.bridge.whenStopped();
  });

  it("keeps stop in effect when an earlier load responds after the command", async () => {
    const player = setup({ resolver: true, mpv: { ...webPlaying } });
    const load = deferred();
    player.holdRequest("/load", load.promise);
    player.bridge.setEnabled(true);
    await flush();
    assert.equal(player.requests.at(-1)?.url.endsWith("/load"), true);
    assert.equal(await player.bridge.command({ action: "stop" }), true);
    player.setMpv({ active: false, playbackStatus: "Stopped", trackId: "t1" });
    load.resolve();
    await flush();
    player.bridge.setEnabled(false, false);
    await flush();
    assert.equal(player.requests.filter(r => r.url.endsWith("/load")).length, 1);
  });

  it("discards a match when the webpage switches songs during resolution", async () => {
    const player = setup({ resolver: true });
    const pending = deferred();
    player.holdEvaluation("download", pending.promise);
    player.bridge.setEnabled(true);
    await flush();
    player.setWeb({ ...webPlaying, trackId: "t2", title: "另一首" });
    pending.resolve();
    await flush();
    assert.equal(player.loads.length, 0);
    player.setMpv({ active: true, playbackStatus: "Playing", trackId: "t2" });
    player.tick();
    await flush();
    assert.equal(player.loads.length, 1);
    assert.equal(player.loads[0].trackId, "t2");
    player.bridge.setEnabled(false);
  });

  it("holds the trial player paused and does not seek the substitute to the trial clock", async () => {
    const player = setup({ resolver: true, alternate: true, mpv: { active: true, playbackStatus: "Playing", trackId: "t1" } });
    player.bridge.setEnabled(true);
    await flush();
    assert.equal(player.loads.length, 1);
    player.setMpv({ active: true, playbackStatus: "Playing", trackId: "t1", position: 70, volume: 1 });
    player.tick();
    await flush();
    assert.deepEqual(player.positionCommands, []);
    assert.match(player.lastSync(), /if \(false\)/);
    assert.match(player.lastSync(), /else if \(true\)/);
    player.bridge.setEnabled(false);
  });

  it("honors stop while waiting for the final web mute before loading", async () => {
    const player = setup({ resolver: true });
    const download = deferred();
    const mute = deferred();
    player.holdEvaluation("download", download.promise);
    player.bridge.setEnabled(true);
    await flush();
    player.holdEvaluation(player.scripts.mute, mute.promise);
    download.resolve();
    await flush();
    assert.equal(player.evaluations.at(-1), player.scripts.mute);
    await player.bridge.command({ action: "stop" });
    mute.resolve();
    await flush();
    player.tick();
    await flush();
    assert.equal(player.loads.length, 0);
    player.bridge.setEnabled(false);
    await flush();
  });

  it("respects pause and stop commands issued during a slow audio match", async () => {
    for (const action of ["pause", "stop"]) {
      const player = setup({ resolver: true, alternate: true });
      const pending = deferred();
      player.holdEvaluation("download", pending.promise);
      player.bridge.setEnabled(true);
      await flush();
      await player.bridge.command({ action });
      player.setMpv({ active: action !== "stop", playbackStatus: action === "stop" ? "Stopped" : "Paused", trackId: "t1" });
      pending.resolve();
      await flush();
      assert.equal(player.loads.length, action === "stop" ? 0 : 1);
      if (action === "pause") assert.equal(player.loads[0].autoplay, false);
      player.bridge.setEnabled(false);
    }
  });

  it("reloads a lost alternate track even though the trial webpage is held paused", async () => {
    const player = setup({ resolver: true, alternate: true, mpv: { active: true, playbackStatus: "Playing", trackId: "t1" } });
    player.bridge.setEnabled(true);
    await flush();
    player.setWeb({ ...webPlaying, playbackStatus: "Paused" });
    player.setMpv({ active: false, playbackStatus: "Stopped" });
    player.tick();
    await flush();
    assert.equal(player.loads.length, 2);
    assert.equal(player.loads[1].autoplay, true);
    player.bridge.setEnabled(false);
  });

  it("dispatches shutdown without evaluating or resuming the page when Steam exits", async () => {
    const player = setup();
    player.bridge.setEnabled(true);
    await flush();
    player.evaluations.length = 0;
    player.requests.length = 0;
    player.bridge.setEnabled(false, false);
    assert.deepEqual(player.evaluations, []);
    assert.deepEqual(player.requests.map(request => ({ url: request.url, keepalive: request.keepalive })), [
      { url: "http://localhost/shutdown", keepalive: true },
    ]);
    await flush();
    player.tick();
    assert.deepEqual(player.evaluations, []);
  });

  it("does not mute or load a resolved track after the backend is disabled", async () => {
    const player = setup();
    const pending = deferred();
    player.holdEvaluation("download", pending.promise);
    player.bridge.setEnabled(true);
    await flush();
    assert.ok(player.evaluations.includes("download"));
    player.bridge.setEnabled(false);
    await flush();
    const evaluationsAfterStop = player.evaluations.length;
    pending.resolve();
    await flush();
    assert.equal(player.evaluations.length, evaluationsAfterStop);
    assert.equal(player.loads.length, 0);
    assert.deepEqual(player.requests.map(request => request.url), ["http://localhost/shutdown"]);
    assert.equal(player.bridge.snapshot().active, false);
  });

  it("ignores a failed old tick after the backend is disabled", async () => {
    const player = setup();
    const pending = deferred();
    player.holdEvaluation("download", pending.promise);
    player.bridge.setEnabled(true);
    await flush();
    player.bridge.setEnabled(false);
    await flush();
    const status = player.bridge.getStatus();
    pending.reject(new Error("old download failed"));
    await flush();
    assert.equal(player.bridge.getStatus(), status);
    assert.equal(player.loads.length, 0);
  });

  it("does not reconnect when a pending endpoint resolves after disable", async () => {
    const player = setup();
    const pending = deferred();
    player.holdEndpoint(pending.promise);
    player.bridge.setEnabled(true);
    await flush();
    player.bridge.setEnabled(false);
    await flush();
    const evaluationsAfterStop = player.evaluations.length;
    pending.resolve();
    await flush();
    assert.equal(player.evaluations.length, evaluationsAfterStop);
    assert.equal(player.requests.length, 0);
  });

  it("aborts HTTP requests and ignores stale state responses on disable", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1" } });
    const pending = deferred();
    player.holdRequest("/state", pending.promise);
    player.bridge.setEnabled(true);
    await flush();
    const request = player.requests.find(request => request.url.endsWith("/state"));
    assert.ok(request);
    player.bridge.setEnabled(false);
    await flush();
    const evaluationsAfterStop = player.evaluations.length;
    pending.resolve();
    await flush();
    assert.equal(request.signal?.aborted, true);
    assert.equal(player.bridge.snapshot().active, false);
    assert.equal(player.evaluations.length, evaluationsAfterStop);
  });

  it("waits for old cleanup before muting a re-enabled backend", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1" } });
    player.bridge.setEnabled(true);
    await flush();
    const pending = deferred();
    const unmute = player.scripts.unmute(true);
    player.holdEvaluation(unmute, pending.promise);
    player.bridge.setEnabled(false);
    await flush();
    const evaluationsDuringCleanup = player.evaluations.length;
    player.bridge.setEnabled(true);
    await flush();
    assert.equal(player.evaluations.length, evaluationsDuringCleanup);
    pending.resolve();
    await flush();
    assert.equal(player.loads.length, 2);
    assert.equal(player.bridge.snapshot().active, true);
  });

  it("discards an old track resolution when disabled and immediately re-enabled", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t2" } });
    const pending = deferred();
    player.holdEvaluation("download", pending.promise);
    player.bridge.setEnabled(true);
    await flush();
    player.bridge.setEnabled(false);
    player.setWeb({ ...webPlaying, trackId: "t2" });
    player.bridge.setEnabled(true);
    await flush();
    pending.resolve();
    await flush();
    assert.deepEqual(player.loads.map(load => load.trackId), ["t2"]);
    assert.equal(player.bridge.snapshot().trackId, "t2");
    assert.ok(player.requests.every(request => !request.url.startsWith("null")));
  });

  it("cancels a queued re-enable if disabled again during cleanup", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1" } });
    player.bridge.setEnabled(true);
    await flush();
    player.posts.length = 0;
    const pending = deferred();
    player.holdEvaluation(player.scripts.unmute(true), pending.promise);
    player.bridge.setEnabled(false);
    player.bridge.setEnabled(true);
    player.bridge.setEnabled(false);
    pending.resolve();
    await flush();
    assert.equal(player.loads.length, 1);
    assert.deepEqual(player.posts, ["shutdown"]);
    assert.equal(player.bridge.snapshot().active, false);
  });

  it("does not issue media commands after a pending web command is disabled", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1" } });
    player.bridge.setEnabled(true);
    await flush();
    const pending = deferred();
    player.holdWebCommand(pending.promise);
    const command = player.bridge.command({ action: "volume", value: 0.6 });
    await flush();
    player.bridge.setEnabled(false);
    await flush();
    pending.resolve();
    assert.equal(await command, false);
    assert.deepEqual(player.volumeCommands, []);
    assert.ok(player.requests.every(request => !request.url.startsWith("null")));
  });

  it("silences the page before reading it and hands the track to mpv", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1" } });
    player.bridge.setEnabled(true);
    await flush();
    assert.equal(player.loads.length, 1);
    assert.equal(player.loads[0].trackId, "t1");
    assert.equal(player.loads[0].autoplay, true);
    const mute = player.evaluations.findIndex(isMute);
    const snapshot = player.evaluations.findIndex(isSnapshot);
    assert.ok(mute >= 0 && mute < snapshot, `mute@${mute} snapshot@${snapshot}`);
    assert.match(player.lastSync(), /if \(true\)/);
  });

  it("waits for the page to start playing before autoplaying", async () => {
    const player = setup({ web: { ...webPlaying, playbackStatus: "Paused" } });
    player.bridge.setEnabled(true);
    await flush();
    assert.equal(player.loads.length, 1);
    assert.equal(player.loads[0].autoplay, false);
  });

  it("hands the page's volume to mpv on load and reconciles the rest", async () => {
    const player = setup({
      web: { ...webPlaying, volume: 0.4 },
      mpv: { active: true, playbackStatus: "Playing", trackId: "t1", volume: 1 },
    });
    player.bridge.setEnabled(true);
    await flush();
    assert.equal(player.loads[0].volume, 0.4);
    assert.deepEqual(player.volumeCommands, [0.4]);
  });

  it("leaves mpv alone when the volume already matches", async () => {
    const player = setup({
      web: { ...webPlaying, volume: 0.4 },
      mpv: { active: true, playbackStatus: "Playing", trackId: "t1", volume: 0.4 },
    });
    player.bridge.setEnabled(true);
    await flush();
    assert.deepEqual(player.volumeCommands, []);
    assert.equal(player.loads[0].volume, 0.4);
  });

  it("sends slider volume changes without waiting for a timer or a blocked state poll", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1", volume: 1 } });
    player.bridge.setEnabled(true);
    await flush();
    const pending = deferred();
    player.holdRequest("/state", pending.promise);
    player.tick();
    await flush();
    player.pushWeb({ ...webPlaying, volume: 0.4 });
    await flush();
    assert.deepEqual(player.volumeCommands, [0.4]);
    assert.equal(player.bridge.snapshot().volume, 0.4);
    pending.resolve();
    await flush();
    assert.equal(player.volumeCommands.every(volume => volume === 0.4), true);
    assert.equal(player.bridge.snapshot().volume, 0.4);
    player.bridge.setEnabled(false);
    await flush();
  });

  it("coalesces rapid slider changes to the latest volume instead of queuing every step", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1", volume: 1 } });
    player.bridge.setEnabled(true);
    await flush();
    const previousRequests = player.requests.filter(request => request.url.endsWith("/command")).length;
    const pending = deferred();
    player.holdRequest("/command", pending.promise);
    player.pushWeb({ ...webPlaying, volume: 0.8 });
    await flush();
    player.pushWeb({ ...webPlaying, volume: 0.6 });
    player.pushWeb({ ...webPlaying, volume: 0.4 });
    player.pushWeb({ ...webPlaying, volume: 0 });
    await flush();
    assert.equal(player.requests.filter(request => request.url.endsWith("/command")).length, previousRequests + 1);
    pending.resolve();
    await flush();
    assert.deepEqual(player.volumeCommands, [0.8, 0]);
    assert.equal(player.bridge.snapshot().volume, 0);
    player.bridge.setEnabled(false);
    await flush();
  });

  it("does not flush queued slider changes after the backend is disabled", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1", volume: 1 } });
    player.bridge.setEnabled(true);
    await flush();
    const previousRequests = player.requests.filter(request => request.url.endsWith("/command")).length;
    const pending = deferred();
    player.holdRequest("/command", pending.promise);
    player.pushWeb({ ...webPlaying, volume: 0.8 });
    player.pushWeb({ ...webPlaying, volume: 0.2 });
    await flush();
    player.bridge.setEnabled(false);
    await flush();
    player.pushWeb({ ...webPlaying, volume: 0.1 });
    pending.resolve();
    await flush();
    assert.equal(player.requests.filter(request => request.url.endsWith("/command")).length, previousRequests + 1);
    assert.equal(player.bridge.snapshot().active, false);
  });

  it("writes media-key volume back to the page so the next tick keeps it", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1" } });
    player.bridge.setEnabled(true);
    await flush();
    await player.bridge.command({ action: "volume", value: 0.6 });
    assert.ok(player.webCommands.includes("volume"));
    assert.deepEqual(player.volumeCommands, [0.6]);
    player.setWeb({ ...webPlaying, volume: 0.6 });
    player.setMpv({ active: true, playbackStatus: "Playing", trackId: "t1", volume: 0.6 });
    player.tick();
    await flush();
    assert.deepEqual(player.volumeCommands, [0.6]);
  });

  it("drags mpv along when the page's progress bar is dragged", async () => {
    const player = setup({
      web: { ...webPlaying, position: 40 },
      mpv: { active: true, playbackStatus: "Playing", trackId: "t1", position: 5 },
    });
    player.bridge.setEnabled(true);
    await flush();
    assert.deepEqual(player.positionCommands, [40_000_000]);
    assert.equal(player.loads[0].position, 40);
  });

  it("leaves mpv alone over a normal drift, a paused mpv, or another song", async () => {
    const player = setup({
      web: { ...webPlaying, position: 40 },
      mpv: { active: true, playbackStatus: "Playing", trackId: "t1", position: 39.4 },
    });
    player.bridge.setEnabled(true);
    await flush();
    assert.deepEqual(player.positionCommands, []);
    // 暂停中谁也不许拽谁：mpv 是音频出口，它停着就得停在原地。
    player.setMpv({ active: true, playbackStatus: "Paused", trackId: "t1", position: 5 });
    player.setWeb({ ...webPlaying, position: 40 });
    player.tick();
    await flush();
    assert.deepEqual(player.positionCommands, []);
    // 网页已经切到下一首而 mpv 还在上一首，进度对账不掺和切歌的事。
    player.setMpv({ active: true, playbackStatus: "Playing", trackId: "t1", position: 5 });
    player.setWeb({ ...webPlaying, trackId: "t2", position: 40 });
    player.tick();
    await flush();
    assert.deepEqual(player.positionCommands, []);
  });

  it("writes progress to the page before touching mpv so the reconcile cannot roll it back", async () => {
    const player = setup({
      web: { ...webPlaying, position: 5 },
      mpv: { active: true, playbackStatus: "Playing", trackId: "t1", position: 5 },
    });
    player.bridge.setEnabled(true);
    await flush();
    await player.bridge.command({ action: "setposition", value: 40_000_000 });
    assert.deepEqual(player.order, ["web:setposition", "mpv:setposition"]);
    player.positionCommands.length = 0;
    player.setWeb({ ...webPlaying, position: 40 });
    player.setMpv({ active: true, playbackStatus: "Playing", trackId: "t1", position: 40 });
    player.tick();
    await flush();
    assert.deepEqual(player.positionCommands, []);
  });

  it("asks the page for the next song when mpv runs out", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1" } });
    player.bridge.setEnabled(true);
    await flush();
    player.setMpv({ active: true, playbackStatus: "Stopped", trackId: "t1", position: 100 });
    player.tick();
    await flush();
    assert.deepEqual(player.webCommands, ["next"]);
    // 过渡期 mpv 还没把新歌播起来，但页面绝不能被按停，否则下一 tick 的快照是 Paused，歌就断了。
    assert.match(player.lastSync(), /else if \(false\)/);
    assert.doesNotMatch(player.lastSync(), /else if \(true\)/);
    player.setWeb({ ...webPlaying, trackId: "t2" });
    player.tick();
    await flush();
    assert.equal(player.loads.length, 2);
    assert.equal(player.loads[1].autoplay, true);
  });

  it("pauses at the end without arming autoplay when a sleep timer requests it", async () => {
    const player = setup({ stopAfterTrack: true, mpv: { active: true, playbackStatus: "Playing", trackId: "t1", position: 10 } });
    player.bridge.setEnabled(true); await flush();
    player.setMpv({ active: true, playbackStatus: "Stopped", trackId: "t1", position: 100 });
    player.tick(); await flush();
    assert.deepEqual(player.posts, ["pause"]);
    assert.deepEqual(player.webCommands, []);
    assert.match(player.lastSync(), /else if \(true\)/);
    player.tick(); await flush(); assert.ok(!player.webCommands.includes("next"));
  });

  it("temporarily disables backend single-track repeat for finish-current timers", async () => {
    const player = setup({ stopAfterTrack: true, web: { ...webPlaying, loopStatus: "Track" } });
    player.bridge.setEnabled(true); await flush(); assert.equal(player.loads[0].loopStatus, "None");
    await player.bridge.command({ action: "loop", value: "Track" } as any);
    assert.equal(player.webCommands.at(-1), "loop");
    assert.deepEqual(player.loopCommands, ["None"]);
  });

  it("keeps disconnected output device status visible after successful polling", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1", audioDeviceStatus: "所选设备已断开，已回退到系统默认输出" } });
    player.bridge.setEnabled(true); await flush(); assert.match(player.bridge.getStatus(), /已断开/);
    player.setMpv({ active: true, playbackStatus: "Playing", trackId: "t1", audioDeviceStatus: "" });
    player.tick(); await flush(); assert.equal(player.bridge.getStatus(), "mpv 已连接");
  });

  it("keeps mpv stopped after an explicit stop", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1" } });
    player.bridge.setEnabled(true);
    await flush();
    await player.bridge.command({ action: "stop" });
    // stop 之后辅助进程里 path 没了，但曲目信息还在，快照仍然带着 t1。
    player.setMpv({ active: false, playbackStatus: "Stopped", trackId: "t1" });
    player.setWeb({ ...webPlaying, playbackStatus: "Paused" });
    player.tick();
    await flush();
    assert.deepEqual(player.webCommands, []);
    assert.equal(player.loads.length, 1);
    assert.match(player.lastSync(), /if \(false\)/);
    assert.match(player.lastSync(), /else if \(true\)/);
  });

  it("reattaches mpv to the same track after the helper restarts", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1" } });
    player.bridge.setEnabled(true);
    await flush();
    // 辅助进程重启后曲目信息是空的，网页却还在同一首上播着。
    player.setMpv({ active: false, playbackStatus: "Stopped", trackId: "" });
    player.tick();
    await flush();
    assert.deepEqual(player.webCommands, []);
    assert.equal(player.loads.length, 2);
    assert.equal(player.loads[1].trackId, "t1");
    assert.equal(player.loads[1].autoplay, true);
  });

  it("follows mpv's pause instead of restarting it", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1" } });
    player.bridge.setEnabled(true);
    await flush();
    player.setMpv({ active: true, playbackStatus: "Paused", trackId: "t1" });
    player.setWeb({ ...webPlaying, playbackStatus: "Paused" });
    player.tick();
    await flush();
    assert.equal(player.loads.length, 1);
    // mpv 暂停时页面必须一起停，否则它会自己切歌。
    assert.match(player.lastSync(), /if \(false\)/);
    assert.match(player.lastSync(), /else if \(true\)/);
    // 页面切了歌也不能把暂停中的 mpv 带起来。
    player.setWeb({ ...webPlaying, trackId: "t2", playbackStatus: "Playing" });
    player.tick();
    await flush();
    assert.equal(player.loads.length, 2);
    assert.equal(player.loads[1].autoplay, false);
  });

  it("pulls the track back in when play arrives after a stop", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1" } });
    player.bridge.setEnabled(true);
    await flush();
    await player.bridge.command({ action: "stop" });
    player.setMpv({ active: false, playbackStatus: "Stopped", trackId: "t1" });
    player.setWeb({ ...webPlaying, playbackStatus: "Paused" });
    player.tick();
    await flush();
    assert.equal(player.loads.length, 1);
    await player.bridge.command({ action: "play" });
    player.tick();
    await flush();
    assert.equal(player.loads.length, 2);
    assert.equal(player.loads[1].autoplay, true);
  });

  it("hands audio back to the page when the backend turns off", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1" } });
    player.bridge.setEnabled(true);
    await flush();
    player.bridge.setEnabled(false);
    await flush();
    assert.match(player.lastUnmute(), /if \(true\)/);
    assert.ok(player.posts.includes("shutdown"));
  });

  it("does not resurrect a page the user explicitly stopped", async () => {
    const player = setup({ mpv: { active: true, playbackStatus: "Playing", trackId: "t1" } });
    player.bridge.setEnabled(true);
    await flush();
    await player.bridge.command({ action: "stop" });
    player.bridge.setEnabled(false);
    await flush();
    assert.match(player.lastUnmute(), /if \(false\)/);
  });
});


describe("MPD playback adapter", () => {
  it("configures MPD before loading audio and leaves a missing mixer alone", async () => {
    const player = setup({ mpd: true, mpv: { active: true, playbackStatus: "Playing", trackId: "t1", volume: null } });
    player.bridge.setEnabled(true);
    await flush();
    assert.equal(player.order[0], "configure");
    assert.equal(player.loads.length, 1);
    assert.deepEqual(player.volumeCommands, []);
    assert.equal(player.bridge.snapshot().volume, null);
    assert.equal(await player.bridge.command({ action: "rate", value: 2 }), false);
    assert.deepEqual(player.webCommands, []);
  });

  it("reports MPD authentication failures before muting the webpage", async () => {
    const player = setup({ mpd: true, configurationError: "MPD 密码认证失败" });
    player.bridge.setEnabled(true);
    await flush();
    assert.match(player.bridge.getStatus(), /MPD 密码认证失败/);
    assert.equal(player.loads.length, 0);
    assert.equal(player.evaluations.some(isMute), false);
  });
});
