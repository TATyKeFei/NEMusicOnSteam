import { type PlayerStore, type SyncState, page } from "./types.ts";

export function installLocalReport(store: PlayerStore, own: SyncState, activeRoom: () => boolean): void {
  own.dispatchRemote = action => {
    own.remoteDepth += 1;
    try { return store.dispatch(action); } finally { own.remoteDepth -= 1; }
  };
  own.reportLocal = payload => {
    if (!activeRoom()) return;
    own.revision += 1;
    own.pending = {
      payload, at: Date.now(), reportAt: Date.now(), seen: own.lastRemote || '', sequence: own.serverSeq,
      positions: Number.isFinite(payload.position) ? [payload.position] : [],
    };
    own.intent = {
      target: payload.ids[1], position: payload.position ?? (Number(store.getState().playing?.resourcePosition) || 0),
      playStatus: payload.playStatus, at: Date.now(), remoteTarget: own.lastRemoteTarget || '', guardUntil: 0,
    };
    store.dispatch({ type: 'async:listenTogetherPlayStatus/reportRequest', payload });
  };
  const seekMark = store.__NEMusicOnSteamSeekMark || (store.__NEMusicOnSteamSeekMark = { action: null });
  if (store.dispatch.__NEMusicOnSteamSyncHookVersion === 2) return;
  const original = store.dispatch.bind(store);
  const hooked: typeof store.dispatch = action => {
    if (action?.type === "async:listenTogetherPlayStatus/setCanReport"
      && action.payload?.isCanReport && store.getState()["async:listenTogether"]?.status === "together") {
      return original({ ...action, payload: { ...action.payload, isCanReport: false } });
    }
    if (action?.type === "playing/setPlayingPosition") {
      const duration = Number(action.payload?.duration);
      const ours = action === seekMark.action;
      if (ours) seekMark.action = null;
      else if (Number.isFinite(duration) && duration >= 0) {
        const state = store.getState();
        const playing = state.playing || {};
        const current = playing.curPlaying || {};
        const id = String(current.trackId ?? current.resourceId ?? "");
        const room = state["async:listenTogether"] || {};
        const roomId = String(room.roomInfo?.roomId || pageRoomId());
        const sync = page.__NEMusicOnSteamSyncPull;
        const stale = sync?.remote && Date.now() < sync.remote.until && sync.remote.revision < sync.revision
          && id === sync.remote.target && id !== sync.intent?.target;
        if (id && ["together", "togetherOwner"].includes(String(room.status || ""))
          && sync?.store === store && sync.roomId === roomId && !sync.remoteDepth && !stale) {
          sync.reportLocal?.({ command: "PROGRESS", position: duration, reason: "force", ids: [id, id], playStatus: playing.playingState ?? 0 });
        }
      }
    }
    if (action?.type === "playing/setPlayingPosition") seekMark.action = action;
    return original(action);
  };
  hooked.__NEMusicOnSteamSyncHookVersion = 2;
  store.dispatch = hooked;
}

function pageRoomId(): string {
  return String(page.__NEMusicOnSteamRoom?.roomId || "");
}
