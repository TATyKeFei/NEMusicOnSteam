import { installLocalReport } from "./local-report.ts";
import { roomQueueOf, songIds } from "./queue.ts";
import type { PlayerStore, Playlist, SyncState } from "./types.ts";

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function remoteQueue(playlist: Playlist | null | undefined): string[] {
  if (!playlist || typeof playlist !== "object") return [];
  const mode = String(playlist.playMode || "").toUpperCase();
  const picked = /RANDOM|SHUFFLE/.test(mode) ? playlist.randomList : playlist.displayList;
  const fallback = playlist.displayList ?? playlist.randomList;
  const resultOf = (value: unknown): unknown[] => value && typeof value === "object" && !Array.isArray(value)
    ? list((value as { result?: unknown[] }).result) : [];
  const raw = Array.isArray(picked) ? picked
    : resultOf(picked).length ? resultOf(picked)
      : resultOf(fallback).length ? resultOf(fallback) : list(fallback);
  return songIds(raw);
}

export function displayQueue(playlist: Playlist | null | undefined): string[] {
  if (!playlist || typeof playlist !== "object") return [];
  const display = playlist.displayList;
  const random = playlist.randomList;
  const resultOf = (value: unknown): unknown[] => value && typeof value === "object" && !Array.isArray(value)
    ? list((value as { result?: unknown[] }).result) : [];
  const raw = Array.isArray(display) ? display
    : resultOf(display).length ? resultOf(display)
      : resultOf(random).length ? resultOf(random) : list(random);
  return songIds(raw);
}

export function install(input: {
  store: PlayerStore;
  own: SyncState;
  activeRoom: () => boolean;
}): { roomQueueOf: typeof roomQueueOf; songIds: typeof songIds; remoteQueue: typeof remoteQueue; displayQueue: typeof displayQueue } {
  installLocalReport(input.store, input.own, input.activeRoom);
  return { roomQueueOf, songIds, remoteQueue, displayQueue };
}
