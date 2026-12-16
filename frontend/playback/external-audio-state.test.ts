import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { emptyExternalAudioState, normalizeExternalAudioState } from "./external-audio-state.ts";

describe("external audio state", () => {
  it("creates independent empty states", () => {
    const first = emptyExternalAudioState();
    const second = emptyExternalAudioState();
    first.title = "changed";
    assert.equal(second.title, "");
  });

  it("normalizes backend payloads while preserving web-owned controls", () => {
    const state = normalizeExternalAudioState({
      active: true, playbackStatus: "invalid" as never, trackId: 123 as never,
      duration: -4, position: Number.NaN, volume: 2, rate: 99, canSeek: true,
    }, {
      ...emptyExternalAudioState(), title: "网页歌名", canGoNext: true, canGoPrevious: false,
    });
    assert.deepEqual(state, {
      ...emptyExternalAudioState(), active: true, title: "网页歌名", trackId: "123",
      duration: 0, position: 0, canSeek: true, canGoNext: true, volume: 1, rate: 4,
    });
  });
});
