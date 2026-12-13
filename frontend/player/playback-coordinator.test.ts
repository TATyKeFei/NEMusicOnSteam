import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TrackState } from "../mpris/mpris.ts";
import type { PlaybackBackend } from "../settings/settings.ts";
import type { EvaluateOptions } from "./player-target.ts";
import { PlaybackCoordinator } from "./playback-coordinator.ts";

function setup(backend: PlaybackBackend = "web") {
  const context = { backend, linux: true, hasView: true, canPlay: true };
  const calls: string[] = [];
  const reads: (EvaluateOptions | undefined)[] = [];
  const snapshot = (trackId: string) => ({ trackId } as TrackState);
  const bridge = (name: string) => ({
    snapshot: () => snapshot(name),
    command: async () => true,
    reconnect() { calls.push(`${name}:reconnect`); },
    setEnabled(enabled: boolean) { calls.push(`${name}:${enabled}`); },
    whenStopped: () => Promise.resolve(),
  });
  const playback = new PlaybackCoordinator({
    backend: () => context.backend,
    isLinux: () => context.linux,
    hasView: () => context.hasView,
    canPlay: () => context.canPlay,
    evaluate: async (_expression, options) => {
      reads.push(options);
      return snapshot("page");
    },
    mpris: {
      snapshot: () => snapshot("mpris"),
      setExternalPlayback(external) { calls.push(`mpris:${external?.snapshot().trackId ?? "web"}`); },
    },
    mpv: bridge("mpv"),
    mpd: bridge("mpd"),
  });
  return { playback, context, calls, reads };
}

describe("playback coordinator", () => {
  it("only uses the Linux MPRIS cache when the caller prefers it", async () => {
    const { playback, context, reads } = setup();
    assert.equal((await playback.readState("prefer-mpris"))?.trackId, "mpris");
    assert.equal((await playback.readState("page"))?.trackId, "page");
    assert.equal((await playback.readState("fresh"))?.trackId, "page");
    context.linux = false;
    assert.equal((await playback.readState("prefer-mpris"))?.trackId, "page");
    assert.deepEqual(reads, [{ awaitPromise: true }, { fresh: true }, undefined]);
    assert.equal(playback.externalSnapshot(), null);
  });

  it("follows the selected external backend for snapshots and reconnection", async () => {
    const { playback, context, calls, reads } = setup();
    playback.reconnect();
    for (const backend of ["mpv", "mpd"] as const) {
      context.backend = backend;
      assert.equal(playback.externalSnapshot()?.trackId, backend);
      assert.equal((await playback.readState("prefer-mpris"))?.trackId, backend);
      assert.equal((await playback.readState("fresh"))?.trackId, backend);
      playback.reconnect();
    }
    assert.deepEqual(reads, []);
    assert.deepEqual(calls, ["mpv:reconnect", "mpd:reconnect"]);
  });

  it("invalidates a pending switch even if a blocked apply becomes playable again", async () => {
    const { playback, context, calls } = setup("mpd");
    playback.apply();
    context.canPlay = false;
    playback.apply();
    context.canPlay = true;
    await Promise.resolve();
    assert.deepEqual(calls, ["mpv:false"]);
  });

  for (const flag of ["hasView", "canPlay"] as const) {
    it(`does not attach a backend if ${flag} becomes false during cleanup`, async () => {
      const { playback, context, calls } = setup("mpv");
      playback.apply();
      context[flag] = false;
      await Promise.resolve();
      assert.deepEqual(calls, ["mpd:false"]);
    });
  }

  it("attaches MPRIS only to the latest selection after rapid switching", async () => {
    const { playback, context, calls } = setup("mpv");
    playback.apply();
    context.backend = "mpd";
    playback.apply();
    context.backend = "mpv";
    playback.apply();
    await Promise.resolve();
    assert.deepEqual(calls, ["mpd:false", "mpv:false", "mpd:false", "mpris:mpv", "mpv:true"]);
  });
});
