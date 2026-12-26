import { PLAYER_ACCESS_SCRIPT } from "./player-access.ts";

/** 网页用 curPlaying.scene 区分漫游与普通歌曲，同一首歌可以同时出现在两个队列中。 */
export const FM_MODE_HELPERS = `
  const queueMode = (...modes) => modes.find(mode =>
    [MODE_ORDER, MODE_CYCLE, MODE_RANDOM, MODE_SINGLE].includes(mode)) || MODE_CYCLE;
  const trackScene = item => item?.scene || item?.fromInfo?.originalScene || '';
  const trackIdOf = item => String(item?.trackId || item?.resourceId || item?.track?.id || item?.id || '');
  const isQueueTrack = (item, queue, fmTrack) => {
    const scene = trackScene(item);
    if (scene) return scene !== 'fm';
    const id = trackIdOf(item);
    return id && id !== trackIdOf(fmTrack) && Array.isArray(queue)
      && queue.some(entry => trackIdOf(entry) === id && trackScene(entry) !== 'fm');
  };
`;

/** 网页切到普通歌曲时会尝试恢复 lastPlayingMode。只在它仍停留在漫游时补一次切换。 */
export const FM_MODE_WATCH_SCRIPT = `(() => {
  ${PLAYER_ACCESS_SCRIPT}
  ${FM_MODE_HELPERS}
  const key = '__NEMusicOnSteamFmModeWatch';
  const previous = globalThis[key];
  if (previous && previous.store === playerStore) return true;
  previous?.stop();
  if (typeof playerStore?.subscribe !== 'function') return false;

  let lastMode, lastId, lastScene, timer;
  const observe = () => {
    const current = playerStore.getState()?.playing;
    if (!current) return;
    if (current.playingMode !== 'playFm') lastMode = current.playingMode;
    // 进入漫游时网页先切模式，后更新歌曲，不能拿尚未换掉的普通歌曲判断退出。
    const id = String(current.resourceTrackId || '');
    if (id !== trackIdOf(current.curPlaying)) return;
    const scene = trackScene(current.curPlaying);
    if (id === lastId && scene === lastScene) return;
    lastId = id;
    lastScene = scene;
    clearTimeout(timer);
    if (!id || scene === 'fm' || current.playingMode !== 'playFm') return;
    timer = setTimeout(() => {
      const state = playerStore.getState();
      const p = state.playing;
      const room = state['async:listenTogether'];
      if (p?.playingMode !== 'playFm' || String(p.resourceTrackId || '') !== id || trackIdOf(p.curPlaying) !== id
        || room?.roomInfo?.roomId || ['together', 'togetherOwner'].includes(room?.status)
        || !isQueueTrack(p.curPlaying, state.playingList?.curPlayingList, state.fmPlaying?.current)) return;
      void setPlayingMode(queueMode(p.lastPlayingMode, lastMode)).catch(() => {});
    }, 0);
  };
  const unsubscribe = playerStore.subscribe(observe);
  const stop = () => {
    clearTimeout(timer);
    unsubscribe();
    window.removeEventListener('pagehide', stop);
    delete globalThis[key];
  };
  globalThis[key] = { store: playerStore, stop };
  window.addEventListener('pagehide', stop, { once: true });
  observe();
  return true;
})()`;
