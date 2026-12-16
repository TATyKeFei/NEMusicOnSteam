/**
 * 网易云的音乐是 Howler 用 html5 模式播的，真实的 <audio> 是 Howler 从自己的对象池里
 * 拿的游离节点，从来不进 DOM，所以光扫 document.querySelector('audio, video') 一只
 * 也找不到，网页和 外部播放器 就会一起出声。这里同时沿 Howler._howls -> _sounds -> _node 走
 * 一遍、装上 HTMLMediaElement.prototype.play 钩子把之后新建的节点挡在出声之前，
 * 并给每个节点挂 volumechange 监听防止 Howler 又把音量调回来。
 * 只静音、绝不 pause：页面一旦被 pause，它的 ended 事件就不会来，歌就不会自己往下走。
 */
export const EXTERNAL_MUTE_SCRIPT = `(() => {
  const key = '__NEMusicOnSteamMpvMedia';
  const bridge = globalThis[key] || {};
  if (!bridge.saved || typeof bridge.saved.clear !== 'function') bridge.saved = new Map();
  if (!bridge.paused || typeof bridge.paused.clear !== 'function') bridge.paused = new Set();
  bridge.originals ||= new WeakMap();
  const collect = root => {
    const media = Array.from(root.querySelectorAll('audio, video'));
    for (const element of Array.from(root.querySelectorAll('*'))) {
      if (element.shadowRoot) media.push(...collect(element.shadowRoot));
    }
    return media;
  };
  const howlerNodes = () => {
    const nodes = [];
    const howler = globalThis.Howler;
    const add = node => { if (node instanceof HTMLMediaElement) nodes.push(node); };
    for (const howl of (howler && howler._howls) || []) {
      if (!howl) continue;
      for (const sound of howl._sounds || []) add(sound && sound._node);
    }
    for (const node of (howler && howler._html5AudioPool) || []) add(node);
    return nodes;
  };
  bridge.silence = element => {
    if (!(element instanceof HTMLMediaElement)) return;
    if (!bridge.saved.has(element)) {
      const original = bridge.originals.get(element) || { volume: element.volume, muted: element.muted };
      bridge.saved.set(element, original);
      bridge.originals.set(element, original);
    }
    if (!element.nemusicMpvGuard) {
      element.nemusicMpvGuard = true;
      element.addEventListener('volumechange', () => {
        if (bridge.active && (element.muted !== true || element.volume !== 0)) {
          element.muted = true;
          element.volume = 0;
        }
      });
    }
    element.muted = true;
    element.volume = 0;
  };
  if (!bridge.playHook && typeof HTMLMediaElement.prototype.play === 'function') {
    bridge.playHook = true;
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (bridge.active) bridge.silence(this);
      else {
        const original = bridge.originals?.get(this);
        if (original) { this.volume = original.volume; this.muted = original.muted; bridge.originals.delete(this); }
      }
      return play.apply(this, arguments);
    };
  }
  bridge.active = true;
  bridge.refresh = () => {
    const full = !bridge.scannedAt || Date.now() - bridge.scannedAt > 10000;
    const nodes = full ? collect(document) : Array.from(document.querySelectorAll('audio, video'));
    if (full) bridge.scannedAt = Date.now();
    const current = new Set(nodes.concat(howlerNodes()));
    for (const element of current) bridge.silence(element);
    for (const element of bridge.saved.keys()) {
      if (!current.has(element) && !element.isConnected && (element.paused || element.ended)) bridge.saved.delete(element);
    }
    const howls = globalThis.Howler?._howls || [];
    for (const howl of bridge.paused) if (!howls.includes(howl)) bridge.paused.delete(howl);
  };
  bridge.refresh();
  globalThis[key] = bridge;
  return bridge.saved.size;
})()`;

function restorePcmClockScript(playing: boolean): string {
  return `
    const pcmUi = globalThis.__NEMusicOnSteamPcmUi;
    delete globalThis.__NEMusicOnSteamPcmUi;
    const pcmPlaying = pcmUi?.store?.getState()?.playing;
    if (pcmUi?.store === globalThis.__NEMusicOnSteamPlayerStore && pcmUi?.trackId
      && String(pcmPlaying?.resourceTrackId || '') === pcmUi.trackId && Number.isFinite(pcmUi.position)) {
      const position = Math.max(0, pcmUi.position - (Number(pcmPlaying.freeTrialInfo?.start) || 0));
      const howls = globalThis.Howler?._howls || [];
      for (const howl of bridge?.paused || []) {
        if (!howls.includes(howl) || typeof howl?.seek !== 'function' || howl.playing?.()) continue;
        if (!(howl._sounds || []).some(sound => sound?._node && !sound._ended)) continue;
        howl.seek(position);
      }
      if (${playing ? "false" : "true"}) pcmUi.store.dispatch({ type: 'playing/onUpdate', payload: { playingState: 1 } });
    }
  `;
}

/**
 * 放开静音；resume 为真时把被我们 pause 掉的页面声音接回去（经 Howler API，
 * 这样页面自己的状态机也一起恢复），让 外部播放器 后端关闭后网页能接着出声。
 */
export function externalUnmuteScript(resume: boolean): string {
  return `(() => {
    const key = '__NEMusicOnSteamMpvMedia';
    const bridge = globalThis[key];
    ${restorePcmClockScript(resume)}
    if (bridge) bridge.active = false;
    const controls = globalThis.__NEMusicOnSteamMpvControls;
    if (controls) {
      controls.active = false;
      controls.allowAction = '';
      controls.actions?.splice?.(0, controls.actions.length);
      if (typeof controls.onClick === 'function') document.removeEventListener('click', controls.onClick, true);
      controls.onClick = null;
      controls.installed = false;
    }
    let restored = 0;
    if (bridge && bridge.saved) {
      for (const entry of bridge.saved) {
        entry[0].volume = entry[1].volume;
        entry[0].muted = entry[1].muted;
        bridge.originals?.delete(entry[0]);
        restored++;
      }
      bridge.saved.clear();
    }
    const paused = bridge && bridge.paused ? Array.from(bridge.paused) : [];
    if (bridge && bridge.paused) bridge.paused.clear();
    if (${resume ? "true" : "false"}) {
      const howler = globalThis.Howler;
      const howls = (howler && howler._howls) || [];
      for (const howl of paused) {
        if (howls.indexOf(howl) < 0 || !howl || typeof howl.play !== 'function') continue;
        if (typeof howl.playing === 'function' && howl.playing()) continue;
        const sounds = howl._sounds || [];
        if (!sounds.some(sound => sound && sound._node && !sound._ended)) continue;
        howl.play();
        restored++;
      }
    }
    return restored;
  })()`;
}

/**
 * 外部播放器 是唯一的音频出口，页面只是播放列表和状态源：外部播放器 在播就把页面接回去，
 * 外部播放器 暂停/停止就把页面 pause 掉，否则页面会静音地把整首歌播完并自动切歌，
 * 新歌一进 loadFromWeb 就又把暂停中的 外部播放器 拉起来。只能经 Howler 的 API 动手，
 * howler 没有给 audio 节点绑 play/pause 事件，直接戳节点页面根本不知道。
 * allowPause 为假表示正处在切歌过渡里，此时页面必须保持播放，不然歌会断。
 */
export function externalSyncScript(playing: boolean, allowPause: boolean, holdWeb = false): string {
  return `(() => {
    const howler = globalThis.Howler;
    const bridge = globalThis.__NEMusicOnSteamMpvMedia;
    ${holdWeb ? "" : restorePcmClockScript(playing)}
    if (!howler || !howler._howls || !bridge) return 0;
    if (!bridge.paused || typeof bridge.paused.clear !== 'function') bridge.paused = new Set();
    const resumable = howl => (howl._sounds || []).some(sound => sound && sound._node && !sound._ended);
    let touched = 0;
    for (const howl of howler._howls) {
      if (!howl || typeof howl.playing !== 'function') continue;
      if (${playing && !holdWeb ? "true" : "false"}) {
        if (howl.playing() || !resumable(howl) || typeof howl.play !== 'function') continue;
        howl.play();
        bridge.paused.delete(howl);
        touched++;
      } else if (${allowPause || holdWeb ? "true" : "false"}) {
        if (!howl.playing()) continue;
        howl.pause();
        bridge.paused.add(howl);
        touched++;
      }
    }
    return touched;
  })()`;
}

export const EXTERNAL_CONTROL_INSTALL_SCRIPT = `(() => {
  const key = '__NEMusicOnSteamMpvControls';
  const existing = globalThis[key];
  const bridge = existing || { actions: [] };
  bridge.active = true;
  if (!bridge.installed) {
    bridge.installed = true;
    bridge.onClick = event => {
      if (!bridge.active) return;
      const target = event.target instanceof Element ? event.target.closest('#btn_pc_minibar_play, #btn_pc_next, #btn_pc_previous') : null;
      if (!target) return;
      const action = target.id === 'btn_pc_next' ? 'next' : target.id === 'btn_pc_previous' ? 'previous' : 'playpause';
      if (bridge.allowAction === action) {
        bridge.allowAction = '';
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      bridge.actions.push(action);
    };
    document.addEventListener('click', bridge.onClick, true);
  }
  // 音量不走 DOM 监听：滑块是 div[role=slider]，拖动时不派发 input/change；
  // tick 拿快照里的网页音量跟 外部播放器 对账（网页 store 才是音量的唯一来源）。
  globalThis[key] = bridge;
  return true;
})()`;

export const EXTERNAL_CONTROL_POLL_SCRIPT = `(() => {
  const bridge = globalThis.__NEMusicOnSteamMpvControls;
  if (!bridge || !Array.isArray(bridge.actions)) return { installed: false, actions: [] };
  return { installed: bridge.installed === true && bridge.active === true, actions: bridge.actions.splice(0, bridge.actions.length) };
})()`;
export const EXTERNAL_MUTE_POLL_SCRIPT = `(() => {
  const bridge = globalThis.__NEMusicOnSteamMpvMedia;
  if (!bridge?.active || typeof bridge.refresh !== 'function') return false;
  bridge.refresh(); return true;
})()`;

export function allowWebActionScript(action: string): string {
  return `(() => { const bridge = globalThis.__NEMusicOnSteamMpvControls; if (bridge) bridge.allowAction = ${JSON.stringify(action)}; return true; })()`;
}

export const CLEAR_WEB_ACTION_SCRIPT = `(() => { const bridge = globalThis.__NEMusicOnSteamMpvControls; if (bridge) bridge.allowAction = ''; return true; })()`;
