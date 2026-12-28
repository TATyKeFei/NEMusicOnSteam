// 网页滑块是 0..1，后端是整数百分比，忽略取整误差。
const VOLUME_EPSILON = 0.01;

export class VolumeSync {
  private volume: number | null = null;
  private version = 0;
  private pending: number | null = null;
  private update: Promise<void> | null = null;

  get value(): number | null { return this.volume; }
  get revision(): number { return this.version; }

  observe(value: number | null | undefined, revision = this.version): boolean {
    if (revision !== this.version || typeof value !== "number" || !Number.isFinite(value)) return false;
    const volume = Math.max(0, Math.min(1, value));
    if (this.volume === volume) return false;
    this.volume = volume;
    this.version++;
    return true;
  }

  needsSync(backend: number | null): boolean {
    return backend != null && this.volume != null && (this.update !== null || Math.abs(this.volume - backend) > VOLUME_EPSILON);
  }

  // 同时只发送一次请求。拖动期间只保留最新值，避免把整个拖动过程重放给后端。
  sync(send: (volume: number) => Promise<void>): Promise<void> {
    this.pending = this.volume;
    if (!this.update) {
      this.update = this.flush(send).finally(() => { this.update = null; });
    }
    return this.update;
  }

  private async flush(send: (volume: number) => Promise<void>): Promise<void> {
    let last: number | null = null;
    while (this.pending !== null) {
      const value = this.pending;
      this.pending = null;
      if (last !== value) await send(value);
      last = value;
    }
  }
}
