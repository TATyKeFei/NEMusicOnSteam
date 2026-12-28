import type { PlayerMode } from "../widget/chrome.ts";
import { sameBounds, type Bounds } from "../widget/layout.ts";
import type { PlayerSettings } from "../settings/settings.ts";
import {
  BROWSER_VIEW_STACK_TOP, setBackgroundThrottlingDisabled,
  type BrowserView, type SteamClient, type SteamPopup, type SteamWindow,
} from "./steam.ts";

const THROTTLE_REFRESH_MS = 2000;

type Dependencies = {
  sharedClient: () => SteamClient | null;
  mode: () => PlayerMode;
  settings: () => Pick<PlayerSettings, "keepAliveWhenCollapsed" | "disableBackgroundThrottling">;
  loaded: () => boolean;
  render: () => Bounds | null;
  report: (status: string) => void;
};

export class PlayerViewport {
  private readonly deps: Dependencies;
  view: BrowserView | null = null;
  owner: SteamWindow | null = null;
  client: SteamClient | null = null;
  parentId: number | null = null;
  desktopFullscreen = false;
  windowFullscreen = false;
  private throttleForced = false;
  throttlingSupported: boolean | null = null;
  private lastBounds: Bounds | null = null;
  private viewVisible = false;
  private lastThrottleAt = 0;
  private viewPopup: SteamPopup | null = null;
  private viewDocument: Document | null = null;
  viewNeedsReattach = false;
  private unregisterChild: (() => void) | null = null;

  constructor(deps: Dependencies) { this.deps = deps; }

  get fullscreen(): boolean { return this.desktopFullscreen || this.windowFullscreen; }

  needsBinding(win: SteamWindow, popup: SteamPopup | null): boolean {
    return this.owner !== win || this.viewPopup !== popup || this.viewDocument !== win.document || this.viewNeedsReattach;
  }

  bind(view: BrowserView, win: SteamWindow, popup: SteamPopup | null, client: SteamClient, id: number): void {
    this.view = view;
    this.client = client;
    this.parentId = id;
    this.owner = win;
    this.lastBounds = null;
    this.viewVisible = false;
    this.bindPopup(popup, win, view);
    this.viewNeedsReattach = win.document.hidden === true;
  }

  detach(): void {
    this.unbindPopup();
    this.view = null;
    this.client = null;
    this.parentId = null;
    this.lastBounds = null;
    this.viewVisible = false;
    this.viewNeedsReattach = false;
  }

  private bindPopup(popup: SteamPopup | null, win: SteamWindow, view: BrowserView): void {
    this.unbindPopup();
    this.viewPopup = popup;
    this.viewDocument = win.document;
    if (popup?.window !== win || popup.RegisterChildBrowserView == null) return;
    try {
      const registration = popup.RegisterChildBrowserView(view);
      this.unregisterChild = typeof registration?.Unregister === "function" ? () => registration.Unregister() : null;
    } catch (error) {
      console.warn("[NEMusic] register child failed", error);
    }
  }

  private unbindPopup(): void {
    const unregister = this.unregisterChild;
    this.unregisterChild = null;
    this.viewPopup = null;
    this.viewDocument = null;
    if (unregister == null) return;
    try {
      unregister();
    } catch (error) {
      console.warn("[NEMusic] unregister child failed", error);
    }
  }

  /** 真正能让 Steam 重建画面的是一次隐藏/显示循环，再调一次 SetVisible(true) 没用。 */
  reattachView(): void {
    const view = this.view;
    if (view == null) return;
    this.lastBounds = null;
    this.viewVisible = false;
    try {
      view.SetVisible(false);
      this.viewNeedsReattach = false;
    } catch (error) {
      console.warn("[NEMusic] reattach failed", error);
    }
    this.syncView(true, this.deps.render());
  }

  // 直接复用 render() 已经算好的 bounds：排一次界面要对整个客户端文档做一次遍历，
  // 而 tick 里原本每帧会跑两遍，中间却什么都没变。
  syncView(force: boolean, bounds: Bounds | null): void {
    const active = this.deps.mode() === "expanded" || (this.deps.mode() === "collapsed" && this.deps.settings().keepAliveWhenCollapsed);
    if (!active || this.view == null) {
      if (this.deps.mode() === "collapsed" && this.view != null) {
        try {
          this.view.SetVisible(false);
          this.viewVisible = false;
          this.view.SetFocus?.(false);
        } catch (error) {
          console.warn("[NEMusic] hide failed", error);
        }
      }
      if (this.deps.mode() === "closed") this.forceThrottle(false);
      else this.refreshThrottle();
      return;
    }
    if (bounds != null) this.applyBounds(bounds, force);
    this.refreshThrottle();
  }

  applyBounds(bounds: Bounds, force: boolean): void {
    if (this.view == null) return;
    if (!force && sameBounds(this.lastBounds, bounds)) {
      // SetVisible 要走客户端的 BrowserView IPC；tick 每秒要跑好几次，所以只在可见性
      // 真的需要翻转时才发。
      if (!this.viewVisible) {
        try {
          this.view.SetVisible(true);
          this.viewVisible = true;
        } catch (error) {
          console.warn("[NEMusic] show failed", error);
        }
      }
      return;
    }
    try {
      this.view.SetWindowStackingOrder?.(BROWSER_VIEW_STACK_TOP);
      this.view.SetBounds(bounds.x, bounds.y, bounds.width, bounds.height);
      this.view.SetVisible(true);
      this.viewVisible = true;
      if (this.deps.mode() === "collapsed") this.view.SetFocus?.(false);
      this.lastBounds = bounds;
    } catch (error) {
      console.warn("[NEMusic] SetBounds failed", error);
      this.deps.report("播放器画面定位失败，可以关掉再打开");
    }
  }

  focusView(): void {
    try {
      this.owner?.SteamClient?.Browser?.NotifyUserActivation?.();
      this.deps.sharedClient()?.Browser?.NotifyUserActivation?.();
      this.view?.NotifyUserActivation?.();
      this.view?.SetFocus?.(true);
    } catch (error) {
      console.warn("[NEMusic] focus failed", error);
    }
  }

  /** 普通点击切桌面全屏；Shift+点击只让网易云铺满当前 Steam 窗口。 */
  setFullscreen = (active: boolean, fillWindow = false): void => {
    const client = this.owner?.SteamClient ?? this.deps.sharedClient();
    const toggle = client?.Window?.ToggleFullScreen;
    if (!active) {
      const wasDesktopFullscreen = this.desktopFullscreen;
      this.desktopFullscreen = false;
      this.windowFullscreen = false;
      if (wasDesktopFullscreen && typeof toggle === "function") {
        try {
          toggle.call(client?.Window, false);
        } catch (error) {
          console.warn("[NEMusic] exit desktop fullscreen failed", error);
        }
      }
      this.syncView(true, this.deps.render());
      return;
    }
    if (fillWindow) {
      if (this.desktopFullscreen) this.setFullscreen(false);
      this.desktopFullscreen = false;
      this.windowFullscreen = true;
      this.syncView(true, this.deps.render());
      return;
    }
    if (typeof toggle !== "function") {
      this.deps.report("这版 Steam 不支持桌面全屏");
      this.desktopFullscreen = false;
      this.windowFullscreen = false;
      this.syncView(true, this.deps.render());
      return;
    }
    try {
      this.windowFullscreen = false;
      this.desktopFullscreen = true;
      toggle.call(client.Window, true);
      this.syncView(true, this.deps.render());
    } catch (error) {
      this.desktopFullscreen = false;
      this.windowFullscreen = false;
      this.deps.report(`切换桌面全屏失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  refreshThrottle(): void {
    if (!this.deps.settings().disableBackgroundThrottling) {
      this.forceThrottle(false);
      return;
    }
    const now = Date.now();
    if (this.throttleForced && now - this.lastThrottleAt < THROTTLE_REFRESH_MS) return;
    this.lastThrottleAt = now;
    this.forceThrottle(true);
  }

  forceThrottle(disabled: boolean): void {
    if (!disabled && !this.throttleForced) return;
    const main = setBackgroundThrottlingDisabled(this.owner?.SteamClient, disabled);
    const shared = setBackgroundThrottlingDisabled(this.deps.sharedClient(), disabled);
    const supported = main || shared;
    this.throttlingSupported = supported;
    if (disabled && !supported && !this.deps.loaded()) {
      this.deps.report("这版 Steam 不能关后台节流，最小化后可能播完不切歌");
    }
    this.throttleForced = disabled && supported;
  }
}
