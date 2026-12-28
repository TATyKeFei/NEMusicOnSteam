import { Dropdown, Field, Toggle } from "millennium";
import type { NotificationMode, NotificationSettingsMode } from "./settings.ts";
import type { SettingsSectionProps } from "./settings-section-types.ts";

const OPTIONS = [{ data: "system", label: "系统通知" }, { data: "steam", label: "Steam 弹窗" }, { data: "none", label: "无" }];

export function NotificationSettings({ player, snapshot, setSnapshot }: SettingsSectionProps) {
  const settings = snapshot.settings;
  return <>
    <Field label="通知设置" description="统一设置所有通知，或分别设置切歌与下载的提醒方式。" bottomSeparator="standard">
      <Dropdown selectedOption={settings.notificationSettingsMode}
        rgOptions={[{ data: "unified", label: "统一" }, { data: "independent", label: "独立" }]}
        onChange={option => setSnapshot(player.updateSettings({ notificationSettingsMode: option.data as NotificationSettingsMode }))} />
    </Field>
    {settings.notificationSettingsMode === "unified" ? <Field label="通知方式" description="切歌、下载完成或失败时统一使用此提醒方式。" bottomSeparator="standard">
      <Dropdown rgOptions={OPTIONS} selectedOption={settings.notificationMode}
        onChange={option => setSnapshot(player.updateSettings({ notificationMode: option.data as NotificationMode }))} />
    </Field> : <>
      <Field label="切歌通知" description="切歌时使用此提醒方式。系统通知走桌面通知（Linux 需要 Python 辅助进程），Steam 弹窗用右下角的 Steam 通知样式，无则不提醒" bottomSeparator="standard">
        <Dropdown rgOptions={OPTIONS} selectedOption={settings.trackNotificationMode}
          onChange={option => setSnapshot(player.updateSettings({ trackNotificationMode: option.data as NotificationMode }))} />
      </Field>
      <Field label="下载通知" description="下载完成或失败时使用的通知方式。" bottomSeparator="standard">
        <Dropdown rgOptions={OPTIONS} selectedOption={settings.downloadNotificationMode}
          onChange={option => setSnapshot(player.updateSettings({ downloadNotificationMode: option.data as NotificationMode }))} />
      </Field>
    </>}
    <Field label="切歌时只在播放器收起后提醒" description="播放器正在前台展开时不发送切歌通知；下载通知不受此限制。" bottomSeparator="standard">
      <Toggle value={settings.trackNotifyOnlyCollapsed}
        onChange={trackNotifyOnlyCollapsed => setSnapshot(player.updateSettings({ trackNotifyOnlyCollapsed }))} />
    </Field>
  </>;
}
