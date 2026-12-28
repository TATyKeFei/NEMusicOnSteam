import { FontSettings } from "./settings-fonts.tsx";
import { Dropdown, Field, Toggle } from "millennium";
import type { SettingsSectionProps } from "./settings-section-types.ts";

const UI_SCALE_OPTIONS = [
  { data: 0.8, label: "80%" }, { data: 0.9, label: "90%" }, { data: 1, label: "100%（默认）" },
  { data: 1.1, label: "110%" }, { data: 1.25, label: "125%" }, { data: 1.5, label: "150%" },
];

export function AppearanceSettings({ player, snapshot, setSnapshot, open = false }: SettingsSectionProps & { open?: boolean }) {
  const settings = snapshot.settings;
  const throttling = snapshot.throttlingSupported == null ? "还没探测"
    : snapshot.throttlingSupported ? "这版 Steam 有这个接口" : "这版 Steam 没有这个接口";
  return <>
    <Field label="网易云界面缩放" description="只缩放内嵌的网易云页面，修改后立即生效" bottomSeparator="standard">
      <Dropdown rgOptions={UI_SCALE_OPTIONS} selectedOption={settings.uiScale}
        onChange={option => setSnapshot(player.updateSettings({ uiScale: Number(option.data) }))} />
    </Field>
    {open && <FontSettings player={player} settings={settings} />}
    <Field label="启动时打开" description="Steam 主窗口出现后自动展开播放器。" bottomSeparator="standard">
      <Toggle value={settings.openOnStart} onChange={openOnStart => setSnapshot(player.updateSettings({ openOnStart }))} />
    </Field>
    <Field label="收起后继续播放" description="收起时藏在右下角留 4 像素的可见画面，避免页面被当成隐藏。关掉的话就真隐藏，切歌可能停。" bottomSeparator="standard">
      <Toggle value={settings.keepAliveWhenCollapsed} onChange={keepAliveWhenCollapsed => setSnapshot(player.updateSettings({ keepAliveWhenCollapsed }))} />
    </Field>
    <Field label="最小化后继续跑页面"
      description={"反复调用 Steam 语音通话用的 SetBackgroundThrottlingDisabled。" + throttling + "。窗口整个最小化之后仍不保证切歌，这是 CEF 的限制"}
      bottomSeparator="standard">
      <Toggle value={settings.disableBackgroundThrottling}
        onChange={disableBackgroundThrottling => setSnapshot(player.updateSettings({ disableBackgroundThrottling }))} />
    </Field>
    <Field label="恢复上次播放" description="重启 Steam 后恢复队列、歌曲和进度，记录最多保留 30 天。" bottomSeparator="standard">
      <Toggle value={settings.restoreSession} onChange={restoreSession => setSnapshot(player.updateSettings({ restoreSession }))} />
    </Field>
    {settings.restoreSession && <Field label="恢复后自动开播" description="关闭时只恢复歌曲和进度，等待手动播放。" bottomSeparator="standard">
      <Toggle value={settings.resumeOnRestore} onChange={resumeOnRestore => setSnapshot(player.updateSettings({ resumeOnRestore }))} />
    </Field>}
  </>;
}
