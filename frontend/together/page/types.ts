import type { TogetherMember } from "../together-player.ts";

export const PLAYING = 2;
export type Playlist = {
  playMode?: string;
  randomList?: unknown[] | { result?: unknown[] };
  displayList?: unknown[] | { result?: unknown[] };
};
export type RemoteCommand = {
  serverSeq?: number | string;
  userId?: number | string;
  targetSongId?: number | string;
  progress?: number | string;
  commandType?: string;
  playStatus?: string | number;
};
type RoomSlice = {
  status?: string;
  roomInfo?: { roomId?: string | number };
  roomMembers?: unknown[];
  otherMember?: unknown;
};
type PageState = {
  playing?: {
    curPlaying?: { trackId?: number | string; resourceId?: number | string };
    playingState?: number;
    resourcePosition?: number;
  };
  host?: { uid?: string | number };
  playingList?: { curPlayingList?: unknown[] };
  "async:listenTogether"?: RoomSlice;
  "async:listenTogetherPlayList"?: { commonPrivilegeList?: unknown[] };
  "async:listenTogetherPlayStatus"?: { isCanReport?: boolean };
};

export type Action = { type: string; payload?: Record<string, unknown> };
type Dispatch = ((action: Action) => unknown) & { __NEMusicOnSteamSyncHookVersion?: number };
export type PlayerStore = {
  getState(): PageState;
  dispatch: Dispatch;
  subscribe?: (listener: () => void) => unknown;
  __NEMusicOnSteamSeekMark?: { action: Action | null };
  __NEMusicOnSteamSyncObserver?: unknown;
};

export type RoomStatus = {
  code?: number;
  inRoom: boolean;
  roomId: string;
  creatorId: string;
  chatRoomId: string;
  members: TogetherMember[];
  failed?: boolean;
  shape?: Record<string, string>;
  roomShape?: Record<string, string>;
};

// 与其他注入脚本共享的页面入口由 sync-player.ts 提供。
export type RoomHelpers = {
  playerStore: PlayerStore | null;
  isRoomHost: (room: RoomSlice, uid: string, roomId: string) => boolean;
  fetchRoomStatus: (roomId: string) => Promise<unknown>;
  parseRoomStatus: (value: unknown) => RoomStatus;
  fillProfiles: (members: TogetherMember[], background: boolean) => Promise<void>;
  rebindRoom: (roomId: string, chatRoomId: string) => boolean;
  shapeOf: (value: unknown) => Record<string, string>;
};

export type LocalCommand = {
  command: "GOTO" | "PLAY" | "PAUSE" | "PROGRESS";
  reason: "force";
  ids: [string, string];
  playStatus: number;
  position?: number;
};

export type SyncState = {
  version: number;
  store: PlayerStore;
  roomId: string;
  last: string;
  at: number;
  queue: string;
  queueAt: number;
  membersAt: number;
  busy: boolean;
  revision: number;
  serverSeq: number;
  handled: boolean;
  applied?: boolean;
  remoteDepth: number;
  knownSongs: Record<string, boolean>;
  remote: { target: string; revision: number; until: number } | null;
  intent: { target: string; position: number; playStatus: number; at: number; remoteTarget: string; guardUntil: number } | null;
  pending: { payload: LocalCommand; at: number; reportAt: number; seen: string; sequence: number; positions: number[] } | null;
  repairing?: { target: string; until: number };
  lastSong?: string;
  lastState?: string;
  lastRemote?: string;
  lastRemoteTarget?: string;
  ignoredHeartbeat?: string;
  closingReport?: boolean;
  dispatchRemote?: (action: Action) => unknown;
  reportLocal?: (payload: LocalCommand) => void;
  finishRepair?: () => void;
  observe?: () => void;
};

export type RoomContext = {
  own: SyncState;
  playerStore: PlayerStore;
  currentSong: () => string;
  localQueue: () => string[];
  activeRoom: () => boolean;
};

export const page = globalThis as typeof globalThis & {
  __NEMusicOnSteamRoomExit?: { store?: PlayerStore };
  __NEMusicOnSteamRoom?: { roomId?: string };
  __NEMusicOnSteamSyncPull?: SyncState;
};
