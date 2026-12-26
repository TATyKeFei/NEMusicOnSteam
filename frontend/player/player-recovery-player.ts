import { PLAYER_ACCESS_SCRIPT } from "./player-access.ts";
import { FM_MODE_HELPERS } from "./fm-mode.ts";

export type PlayerRecoverySnapshot = {
  accountId?: string;
  href: string;
  current: Record<string, unknown> | null;
  queue: unknown[];
  position: number;
  playing: boolean;
  volume: number;
  mode: string;
  lastPlayingMode?: string;
};

const PLAYER_READY_ACCESS_SCRIPT = `
  const waitForPlayerReady = async () => {
    const required = ['playing', 'playingList', 'download', 'async:listenTogetherPlayList', 'async:listenTogetherPlayStatus', 'async:cloudList'];
    for (let attempt = 0; attempt < 50; attempt++) {
      const store = findPlayerStore();
      const state = store?.getState();
      if (document.querySelector('#page_pc_mini_bar') && document.querySelector('#btn_pc_minibar_play')
        && state && required.every(key => state[key] != null)) return store;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return null;
  };
`;

export const PLAYER_READY_SCRIPT = `(async () => {
  ${PLAYER_ACCESS_SCRIPT}
  ${PLAYER_READY_ACCESS_SCRIPT}
  return Boolean(await waitForPlayerReady());
})()`;

/** 完整快照用于迁移页面；周期检查带回已变化的队列，响应丢失后可用版本号重取。 */
export function playerRecoveryScript(knownQueueRevision?: string): string {
  return `(() => {
  const owned = new URL(location.href).searchParams.has('nemusic_view')
    || Boolean(globalThis.__NEMusicOnSteamViewToken || globalThis.__nemusicFullscreenButton || globalThis.__NEMusicOnSteamPlayerStore);
  if (!owned) return null;
  ${PLAYER_ACCESS_SCRIPT}
  if (!playerStore) return { owned: true, snapshot: null };
  const media = Array.from(document.querySelectorAll('audio, video'));
  for (const howl of globalThis.Howler?._howls || []) {
    for (const sound of howl._sounds || []) {
      if (sound._node) media.push(sound._node);
    }
  }
  for (const element of globalThis.__NEMusicOnSteamMpvMedia?.saved?.keys?.() || []) media.push(element);
  const active = media.find(element => !element.paused && !element.ended)
    || media.find(element => Number(element.currentTime) > 0);
  const progress = document.querySelector('[role="slider"][aria-label="播放进度调节"]');
  const state = playerStore.getState();
  const queue = Array.isArray(state.playingList?.curPlayingList) ? state.playingList.curPlayingList : [];
  let cache = globalThis.__NEMusicOnSteamRecoveryQueue;
  if (!cache || cache.store !== playerStore) {
    cache = { store: playerStore, queue: null, version: 0, prefix: Date.now().toString(36) + Math.random().toString(36).slice(2) };
    globalThis.__NEMusicOnSteamRecoveryQueue = cache;
  }
  if (!cache.queue || cache.queue.length !== queue.length || queue.some((item, index) => item !== cache.queue[index])) {
    cache.queue = queue.slice(); cache.version++;
  }
  const queueRevision = cache.prefix + ':' + cache.version;
  const includeQueue = ${knownQueueRevision === undefined ? "true" : `queueRevision !== ${JSON.stringify(knownQueueRevision)}`};
  const position = active?.currentTime ?? playing?.restoreResource?.current ?? progress?.getAttribute('aria-valuenow') ?? 0;
  return { owned: true, queueRevision, snapshot: {
    accountId: String(state.host?.uid || ''),
    href: location.href,
    current: playing?.curPlaying || null,
    ...(includeQueue ? { queue } : {}),
    position: Math.max(0, Number(position) || 0),
    playing: playing?.playingState === 2,
    volume: Number.isFinite(playing?.playingVolume) ? playing.playingVolume : 1,
    mode: playing?.playingMode || 'playOrder',
    ...(playing?.playingMode === 'playFm' ? { lastPlayingMode: playing.lastPlayingMode } : {}),
  } };
})()`;
}

export const PLAYER_RECOVERY_SCRIPT = playerRecoveryScript();

export const PLAYER_RETIRE_SCRIPT = `(async () => {
  ${PLAYER_ACCESS_SCRIPT}
  globalThis.__NEMusicOnSteamRetired = true;
  globalThis.__NEMusicOnSteamStateWatch?.stop();
  globalThis.__NEMusicOnSteamFmModeWatch?.stop();
  if (typeof HTMLMediaElement !== 'undefined') {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (globalThis.__NEMusicOnSteamRetired) return Promise.resolve();
      return play.apply(this, arguments);
    };
  }
  const silence = element => {
    element.muted = true;
    element.volume = 0;
    element.pause?.();
  };
  for (const element of document.querySelectorAll('audio, video')) silence(element);
  for (const howl of globalThis.Howler?._howls || []) {
    for (const sound of howl._sounds || []) {
      if (sound._node) silence(sound._node);
    }
    howl.stop?.();
  }
  for (const element of globalThis.__NEMusicOnSteamMpvMedia?.saved?.keys?.() || []) silence(element);
  if (playerStore) playerStore.dispatch({ type: 'playing/pause' });
  return true;
})()`;

export function playerRestoreScript(snapshot: PlayerRecoverySnapshot): string {
  return `(async () => {
    const snapshot = ${JSON.stringify(snapshot)};
    ${PLAYER_ACCESS_SCRIPT}
    ${PLAYER_READY_ACCESS_SCRIPT}
    ${FM_MODE_HELPERS}
    const store = await waitForPlayerReady();
    if (!store) throw new Error('网易云页面尚未完成初始化，未恢复播放');
    if (!snapshot.current) return true;
    if (snapshot.accountId && String(store.getState()?.host?.uid || '') !== snapshot.accountId) throw new Error('登录账号已改变，未恢复其他账号的播放队列');
    const mode = { playingMode: snapshot.mode };
    if (snapshot.mode === 'playFm') {
      const state = store.getState();
      const previous = queueMode(snapshot.lastPlayingMode, state.playing.playingMode, state.playing.lastPlayingMode);
      if (isQueueTrack(snapshot.current, snapshot.queue, state.fmPlaying?.current)) mode.playingMode = previous;
      else mode.lastPlayingMode = previous;
    }
    await store.dispatch({ type: 'playingList/onUpdate', payload: { curPlayingList: snapshot.queue } });
    await store.dispatch({ type: 'playing/onUpdate', payload: mode });
    await store.dispatch({ type: 'playing/setVolume', payload: { volume: snapshot.volume } });
    await store.dispatch({ type: 'playing/setPlaying', payload: {
      trackIn: snapshot.current,
      playingState: snapshot.playing ? 2 : 1,
      noAddToHistory: true,
      isForceSetPlaying: true,
    } });
    const trackId = String(snapshot.current.resourceId || snapshot.current.trackId || snapshot.current.track?.id || '');
    let restored = !snapshot.playing;
    if (!snapshot.playing) await store.dispatch({ type: 'playing/onUpdate', payload: {
      restoreResource: { trackId, current: snapshot.position },
    } });
    for (let attempt = 0; attempt < 100; attempt++) {
      if (!snapshot.playing) break;
      const state = store.getState().playing;
      if (String(state.resourceTrackId || '') === trackId && state.resourceDuration > 0) {
        const trialStart = Number(state.freeTrialInfo?.start) || 0;
        await store.dispatch({ type: 'playing/setPlayingPosition', payload: { duration: Math.max(0, snapshot.position - trialStart) } });
        restored = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!restored) throw new Error('网易云未恢复原歌曲，请手动继续播放');
    if (!snapshot.playing) await store.dispatch({ type: 'playing/pause' });
    return true;
  })()`;
}

export const PLAYER_RECOVERY_CHECKPOINT_SCRIPT = `(() => {
  const key = 'nemusic.onsteam.recovery.v1';
  const checkpoint = JSON.parse(localStorage.getItem(key) || 'null');
  if (!checkpoint || Date.now() - checkpoint.savedAt > 300000) return null;
  return checkpoint.snapshot || null;
})()`;

export const PLAYER_RECOVERY_CLEAR_SCRIPT = `(() => {
  localStorage.removeItem('nemusic.onsteam.recovery.v1');
  return true;
})()`;
