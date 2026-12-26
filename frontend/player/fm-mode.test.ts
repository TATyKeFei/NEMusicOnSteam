import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createContext, runInContext } from "node:vm";
import { commandScript } from "../mpris/mpris-player.ts";
import { CROSSFADE_QUEUE_SCRIPT } from "../playback/crossfade-player.ts";
import { FM_MODE_WATCH_SCRIPT } from "./fm-mode.ts";

function page() {
  const queue = [1, 2, 3, 4].map(id => ({ scene: "playlist", resourceId: id, track: { id, name: String(id), dt: 100000 } }));
  const fm = { ...queue[0], scene: "fm" };
  const playing = { playingVolume: 1, playingMode: "playFm", lastPlayingMode: "playFm",
    curPlaying: fm, resourceTrackId: "1" };
  const state = { playing, playingList: { curPlayingList: queue }, fmPlaying: { current: fm.track },
    "async:listenTogether": { status: "alone" } };
  const modes: string[] = [];
  const listeners = new Set<() => void>();
  const timers = new Map<number, () => void>();
  let serial = 0, hide: (() => void) | undefined;
  const update = (patch: Partial<typeof playing>) => {
    Object.assign(playing, patch);
    for (const listener of listeners) listener();
  };
  const select = (curPlaying: typeof fm) => update({ curPlaying, resourceTrackId: String(curPlaying.resourceId) });
  const nextButton = {
    click() {
      if (playing.playingMode === "playFm") return select({ ...fm, resourceId: 99 });
      const index = queue.findIndex(item => item.resourceId === playing.curPlaying.resourceId);
      select(queue[index + 1]);
    },
  };
  const store = {
    getState: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
    dispatch(action: { type: string; payload: { playingMode: string } }) {
      assert.equal(action.type, "playing/switchPlayingMode");
      modes.push(action.payload.playingMode);
      update({ lastPlayingMode: playing.playingMode, playingMode: action.payload.playingMode });
    },
  };
  const context = createContext({
    __NEMusicOnSteamPlayerStore: store, __NEMusicOnSteamPlayerStoreSource: {},
    document: { querySelectorAll: () => [],
      querySelector: (selector: string) => selector === '[title^="下一首"]' ? nextButton : null },
    window: { addEventListener: (_: string, listener: () => void) => { hide = listener; },
      removeEventListener: () => { hide = undefined; } },
    setTimeout(fn: () => void) { timers.set(++serial, fn); return serial; },
    clearTimeout(id: number) { timers.delete(id); },
  });
  return {
    playing, queue, fm, state, modes, listeners, update, select,
    watch: () => runInContext(FM_MODE_WATCH_SCRIPT, context),
    skip: () => runInContext(commandScript({ action: "next" }), context),
    next: () => runInContext(CROSSFADE_QUEUE_SCRIPT, context).song?.id,
    hide: () => hide?.(),
    settle() { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } },
  };
}

describe("私人漫游与普通队列切换", () => {
  it("两个模式都卡在漫游时，选歌后连续切歌沿用当前队列", async () => {
    const p = page();
    p.watch();
    p.settle();
    assert.equal(p.next(), undefined);
    assert.equal(await p.skip(), true);
    assert.equal(p.playing.resourceTrackId, "99");
    p.select(p.queue[1]);
    p.settle();
    assert.equal(p.next(), 3);
    assert.equal(await p.skip(), true);
    assert.equal(p.playing.resourceTrackId, "3");
    p.settle();
    assert.equal(p.next(), 4);
    assert.equal(await p.skip(), true);
    assert.equal(p.playing.resourceTrackId, "4");
    assert.deepEqual(p.modes, ["playCycle"]);
  });

  it("进入漫游时允许先更新模式，漫游中切歌和修改队列不退出，选回同一首普通歌曲时退出", () => {
    const p = page();
    p.update({ playingMode: "playOrder", curPlaying: p.queue[0] });
    p.watch();
    p.update({ playingMode: "playFm" });
    p.settle();
    p.select(p.fm);
    p.select({ ...p.queue[1], scene: "fm" });
    p.queue.push({ ...p.queue[1] });
    p.update({ playingVolume: 0.3 });
    p.settle();
    assert.deepEqual(p.modes, []);
    p.select(p.queue[1]);
    p.settle();
    assert.deepEqual(p.modes, ["playOrder"]);
  });

  it("恢复网页记住的普通播放模式，忽略已经由网页完成的切换", () => {
    for (const mode of ["playRandom", "playOneCycle", "playCycle", "playOrder"]) {
      const p = page();
      p.update({ lastPlayingMode: mode });
      p.watch();
      p.select(p.queue[0]);
      p.settle();
      assert.deepEqual(p.modes, [mode]);
    }
    const p = page();
    p.watch();
    p.select(p.queue[1]);
    p.update({ playingMode: "playRandom" });
    p.settle();
    assert.deepEqual(p.modes, []);
  });

  it("等待当前歌曲和播放资源一致，期间不干预一起听或重新进入漫游", () => {
    const p = page();
    p.watch();
    p.select(p.queue[1]);
    p.select(p.fm);
    p.settle();
    p.state["async:listenTogether"].status = "together";
    p.select(p.queue[1]);
    p.settle();
    p.state["async:listenTogether"].status = "alone";
    p.update({ curPlaying: p.queue[2] });
    p.settle();
    assert.deepEqual(p.modes, []);
    p.update({ resourceTrackId: "3" });
    p.settle();
    assert.deepEqual(p.modes, ["playCycle"]);
  });

  it("歌曲缺少来源时，只在普通队列命中且不是当前漫游歌曲时恢复", () => {
    const p = page();
    p.watch();
    p.select({ ...p.queue[0], scene: "" });
    p.settle();
    p.select({ ...p.queue[0], scene: "", resourceId: 12 });
    p.settle();
    assert.deepEqual(p.modes, []);
    p.select({ ...p.queue[1], scene: "" });
    p.settle();
    assert.deepEqual(p.modes, ["playCycle"]);
  });

  it("已卡在普通歌曲时也能恢复，只订阅一次，关闭页面时取消待处理的切换", () => {
    const p = page();
    p.select(p.queue[1]);
    p.watch();
    p.watch();
    assert.equal(p.listeners.size, 1);
    p.settle();
    assert.deepEqual(p.modes, ["playCycle"]);
    p.update({ playingMode: "playFm", curPlaying: p.fm, resourceTrackId: "1" });
    p.select(p.queue[0]);
    p.hide();
    p.settle();
    assert.equal(p.listeners.size, 0);
    assert.deepEqual(p.modes, ["playCycle"]);
  });
});
