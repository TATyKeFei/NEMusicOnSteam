import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createContext, runInContext } from "node:vm";
import { SNAPSHOT_SCRIPT } from "../player/player-access.ts";
import { WEB_PRELOAD_CLEAR_SCRIPT, webPreloadScript } from "./web-preload-player.ts";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const path = "/api/song/enhance/player/url/v1";
const nextRequest = { ids: "[2]", level: "exhigh", encodeType: "mp3" };

function page(onSeek?: (position: number) => void) {
  const state = {
    playing: { playingVolume: 1, resourceTrackId: 1, resourceDuration: 100, playingMode: "playOrder", playingState: 2 },
    playingList: { curPlayingList: [
      { resourceId: 1, track: { id: 1, name: "first", dt: 100000 } },
      { resourceId: 2, track: { id: 2, name: "second", dt: 120000 } },
    ] },
    host: { isAnonymous: false },
    setting: { quantity: { listenReg: 320, listenAnon: 128 } },
    "async:listenTogether": { status: "", roomInfo: { roomId: "" } },
  };
  const store = { getState: () => state, dispatch: (action: { type: string; payload: { duration: number } }) => {
    if (onSeek && action.type === "playing/setPlayingPosition") return onSeek(action.payload.duration);
    throw new Error("preload must not change playback");
  } };
  const current = { currentTime: 80, duration: 100, readyState: 4, paused: false, ended: false };
  const media: Media[] = [];
  class Media {
    src = "";
    preload = "";
    muted = false;
    loads = 0;
    pauses = 0;
    onerror: (() => void) | null = null;
    constructor() { media.push(this); }
    load() { this.loads++; }
    pause() { this.pauses++; }
    play() { throw new Error("preloaded audio must never play"); }
    removeAttribute(name: string) { if (name === "src") this.src = ""; }
  }
  const calls: { url: string; data: typeof nextRequest; signal?: AbortSignal }[] = [];
  let gate: Promise<void> | null = null;
  let trial = false;
  let now = 1000;
  const network = { default: async (url: string, options: { data: typeof nextRequest; signal?: AbortSignal }) => {
    calls.push({ url, data: options.data, signal: options.signal });
    await gate;
    const id = JSON.parse(options.data.ids)[0];
    return new Response(JSON.stringify({ code: 200, data: [{ id, url: `https://audio.example/${id}.mp3`,
      md5: "md5", expi: 300, level: options.data.level, freeTrialInfo: trial ? { start: 0, end: 30 } : null }] }));
  } };
  const original = network.default;
  const loader = Object.assign(() => network, { m: { network: function () { return { rawFetch: true, FetchWithRPC: true }; } }, c: {} });
  const context = createContext({
    __NEMusicOnSteamPlayerStore: store, __NEMusicOnSteamPlayerStoreSource: {},
    __NEMusicOnSteamWebpackRequire: loader,
    document: { querySelectorAll: (selector: string) => selector === "audio, video" ? [current] : [], querySelector: () => null },
    navigator: { mediaSession: { metadata: { title: "first" }, playbackState: "playing" } },
    location: { href: "https://music.163.com/st/webplayer" },
    Audio: Media, Response, URL, URLSearchParams, AbortController, Date: { now: () => now },
  });
  return {
    state, current, media, calls, network, original, context,
    tick: () => runInContext(webPreloadScript(true), context),
    stop: () => runInContext(WEB_PRELOAD_CLEAR_SCRIPT, context),
    request: async (data = nextRequest) => (await network.default(path, { data })).json(),
    hold: (value: Promise<void>) => { gate = value; },
    trial: () => { trial = true; },
    advance: (milliseconds: number) => { now += milliseconds; },
  };
}

describe("web next-track preloading", () => {
  it("silently buffers the next song without replacing native playback requests", async () => {
    const fixture = page();
    assert.equal(fixture.tick(), true);
    await flush();
    assert.equal(fixture.calls.length, 1);
    assert.equal(fixture.media.length, 1);
    assert.equal(fixture.media[0].src, "https://audio.example/2.mp3");
    assert.equal(fixture.media[0].muted, true);
    assert.equal(fixture.media[0].preload, "auto");
    assert.equal(fixture.network.default, fixture.original);
    const result = await fixture.request();
    assert.equal(result.data[0].id, 2);
    assert.equal(result.data[0].md5, "md5");
    assert.equal(fixture.calls.length, 2);
    assert.equal(fixture.current.currentTime, 80);
    fixture.tick();
    await flush();
    assert.equal(fixture.network.default, fixture.original);
    assert.equal(fixture.media.length, 1);
  });

  it("leaves fresh URL resolution to native playback, including trial and spatial audio options", async () => {
    const fixture = page();
    fixture.tick();
    await flush();
    fixture.trial();
    const data = { ...nextRequest, trialMode: 1, immerseType: "c51" };
    const result = await fixture.request(data);
    assert.deepEqual(result.data[0].freeTrialInfo, { start: 0, end: 30 });
    assert.equal(fixture.calls.at(-1)?.data, data);
    await fixture.request({ ...nextRequest, ids: "[3]" });
    await fixture.request({ ...nextRequest, level: "lossless" });
    assert.equal(fixture.calls.length, 4);
    fixture.advance(301000);
    await fixture.request();
    assert.equal(fixture.calls.length, 5);
  });

  it("does not report or preload from the previous song's clock while the page switches tracks", async () => {
    const fixture = page();
    fixture.state.playingList.curPlayingList.push({ resourceId: 3, track: { id: 3, name: "third", dt: 100000 } });
    fixture.tick();
    await flush();
    fixture.state.playing.resourceTrackId = 2;
    fixture.state.playing.resourceDuration = 120;
    const read = () => runInContext(SNAPSHOT_SCRIPT, fixture.context);
    assert.equal(read().position, 0);
    fixture.tick();
    await flush();
    assert.equal(fixture.calls.length, 1);
    assert.equal(fixture.media[0].src, "");
    assert.equal(fixture.current.currentTime, 80);
    fixture.current.currentTime = 0.5;
    assert.equal(read().position, 0.5);
    fixture.current.currentTime = 80;
    fixture.tick();
    await flush();
    assert.equal(fixture.calls[1].data.ids, "[3]");
  });

  it("corrects a carried position only once when the new Howler audio actually starts there", async () => {
    const seeks: number[] = [];
    const fixture = page(position => seeks.push(position));
    const node = { currentSrc: "first.mp3", currentTime: 80, paused: false, ended: false };
    fixture.context.Howler = { _howls: [{ _sounds: [{ _node: node }] }] };
    fixture.tick();
    await flush();
    Object.assign(fixture.state.playing, { resourceTrackId: 2, playId: "2_session", resourceDuration: 120 });
    fixture.tick();
    assert.deepEqual(seeks, []);
    node.currentSrc = "second.mp3";
    node.currentTime = 80.5;
    fixture.tick();
    fixture.tick();
    assert.deepEqual(seeks, [0]);
  });

  it("rejects stale progress clamped to the shorter song's duration, but not a later seek", async () => {
    const fixture = page();
    fixture.tick();
    await flush();
    fixture.state.playing.resourceTrackId = 2;
    fixture.state.playing.resourceDuration = 60;
    fixture.current.currentTime = 60;
    const read = () => runInContext(SNAPSHOT_SCRIPT, fixture.context);
    assert.equal(read().position, 0);
    fixture.current.currentTime = 0;
    assert.equal(read().position, 0);
    fixture.current.currentTime = 60;
    assert.equal(read().position, 60);
  });

  it("leaves normal starts, explicit restores, paused playback and unrelated seeks alone", async () => {
    for (const change of ["normal", "restore", "paused", "seek", "trial", "stale-id", "cancelled"]) {
      const seeks: number[] = [];
      const fixture = page(position => seeks.push(position));
      const node = { currentSrc: "first.mp3", currentTime: 80, paused: false, ended: false };
      fixture.context.Howler = { _howls: [{ _sounds: [{ _node: node }] }] };
      fixture.tick();
      await flush();
      if (change === "cancelled") {
        node.currentTime = fixture.current.currentTime = 25;
        fixture.tick();
      }
      Object.assign(fixture.state.playing, { resourceTrackId: 2, playId: change === "stale-id" ? "1_session" : "2_session",
        restoreResource: change === "restore" ? { trackId: "2", current: 80 } : null,
        freeTrialInfo: change === "trial" ? { start: 30 } : null });
      node.currentSrc = "second.mp3";
      node.currentTime = change === "normal" ? 0.2 : change === "seek" ? 54 : fixture.current.currentTime;
      node.paused = change === "paused";
      fixture.tick();
      assert.deepEqual(seeks, [], change);
    }
  });

  it("cancels buffering on queue changes, seeking away, or disabling", async () => {
    const fixture = page();
    fixture.tick();
    await flush();
    fixture.state.playingList.curPlayingList[1].resourceId = 3;
    fixture.state.playingList.curPlayingList[1].track.id = 3;
    fixture.tick();
    await flush();
    assert.equal(fixture.media[0].src, "");
    assert.equal(fixture.media[1].src, "https://audio.example/3.mp3");
    fixture.current.currentTime = 10;
    fixture.tick();
    assert.equal(fixture.media[1].src, "");
    fixture.current.currentTime = 80;
    fixture.tick();
    await flush();
    fixture.stop();
    assert.equal(fixture.media[2].src, "");
    assert.equal(fixture.network.default, fixture.original);
    assert.equal(fixture.context.__NEMusicOnSteamWebPreload, undefined);
  });

  it("keeps current playback and native requests intact when the preload fails", async () => {
    const fixture = page();
    fixture.tick();
    await flush();
    fixture.media[0].onerror?.();
    assert.equal(fixture.media[0].src, "");
    assert.equal(fixture.current.currentTime, 80);
    assert.equal(fixture.current.paused, false);
    assert.equal(fixture.state.playing.resourceTrackId, 1);
    const result = await fixture.request();
    assert.equal(result.data[0].url, "https://audio.example/2.mp3");
    assert.equal(fixture.calls.length, 2);
    assert.equal(fixture.network.default, fixture.original);
    fixture.tick();
    await flush();
    assert.equal(fixture.calls.length, 2);
    assert.equal(fixture.media.length, 1);
  });

  it("uses the page's current quality and discards the old quality buffer", async () => {
    const fixture = page();
    fixture.tick();
    await flush();
    fixture.state.setting.quantity.listenReg = 999;
    fixture.tick();
    await flush();
    assert.equal(fixture.media[0].src, "");
    assert.equal(fixture.calls[1].data.level, "lossless");
    assert.equal(fixture.calls[1].data.encodeType, "flac");
  });

  it("discards URL resolution that finishes after disabling", async () => {
    const fixture = page();
    let release!: () => void;
    fixture.hold(new Promise<void>(resolve => { release = resolve; }));
    fixture.tick();
    await flush();
    fixture.stop();
    assert.equal(fixture.calls[0].signal?.aborted, true);
    release();
    await flush();
    assert.equal(fixture.media.length, 0);
    assert.equal(fixture.context.__NEMusicOnSteamWebPreload, undefined);
  });

  it("leaves trial audio and unsupported playback modes to normal playback", async () => {
    for (const mode of ["playRandom", "playOneCycle", "playFm"]) {
      const fixture = page();
      fixture.state.playing.playingMode = mode;
      fixture.tick();
      await flush();
      assert.equal(fixture.calls.length, 0);
    }
    const room = page();
    room.state["async:listenTogether"].roomInfo.roomId = "room";
    room.tick();
    await flush();
    assert.equal(room.calls.length, 0);
    const fixture = page();
    fixture.trial();
    fixture.tick();
    await flush();
    assert.equal(fixture.media.length, 0);
    await fixture.request();
    assert.equal(fixture.calls.length, 2);
  });
});
