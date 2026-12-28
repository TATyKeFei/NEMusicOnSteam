import assert from "node:assert/strict";
import { it } from "node:test";
import { SessionRecovery } from "./session-recovery.ts";
import type { PlayerRecoverySnapshot } from "./player-recovery-player.ts";

const snapshot: PlayerRecoverySnapshot = {
  current: { trackId: "1" }, queue: [{ trackId: "1" }], position: 10, volume: 0.3, playing: true, mode: "playOrder", href: "",
};

it("never merges a delayed checkpoint into the next document's session", async () => {
  let release!: (value: unknown) => void;
  const delayed = new Promise(resolve => { release = resolve; });
  const saved: PlayerRecoverySnapshot[] = [];
  let reads = 0;
  const recovery = new SessionRecovery({
    settings: () => ({ playbackBackend: "web", restoreSession: true, resumeOnRestore: false }),
    external: () => null,
    read: () => null,
    save: value => saved.push(value),
    evaluate: async () => ++reads === 1 ? delayed : { snapshot },
    recoveryVolume: volume => volume,
  });
  const pending = recovery.capture();
  recovery.beginPage();
  await recovery.capture();
  assert.equal(reads, 1);
  recovery.finishPage();
  await recovery.capture();
  release({ snapshot: { ...snapshot, position: 99 } });
  await pending;
  assert.equal(recovery.snapshot?.position, 10);
  assert.deepEqual(saved, [snapshot]);
  recovery.persist(true);
  assert.equal(saved.at(-1)?.playing, false);
  assert.equal(recovery.snapshot?.playing, true);
});
