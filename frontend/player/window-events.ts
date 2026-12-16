type WindowTarget = EventTarget & { document: EventTarget & { readonly hidden: boolean } };

export class PlayerWindowEvents {
  private resizeTarget: WindowTarget | null = null;
  private visibilityTarget: WindowTarget["document"] | null = null;
  private readonly onResize: () => void;
  private readonly onVisibilityChange: () => void;

  constructor(onResize: () => void, onVisibilityChange: () => void) {
    this.onResize = onResize;
    this.onVisibilityChange = onVisibilityChange;
  }

  get hidden(): boolean {
    return this.visibilityTarget?.hidden === true;
  }

  bind(win: WindowTarget): void {
    if (this.resizeTarget !== win) {
      this.unbind();
      this.resizeTarget = win;
      win.addEventListener("resize", this.onResize);
    }
    const document = win.document;
    if (this.visibilityTarget !== document) {
      this.visibilityTarget?.removeEventListener("visibilitychange", this.onVisibilityChange);
      this.visibilityTarget = document;
      document.addEventListener("visibilitychange", this.onVisibilityChange);
    }
  }

  unbind(): void {
    this.resizeTarget?.removeEventListener("resize", this.onResize);
    this.visibilityTarget?.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.resizeTarget = null;
    this.visibilityTarget = null;
  }
}
