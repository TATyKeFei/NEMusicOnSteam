import { Diagnostics } from "./settings-extras.tsx";
import { Field } from "millennium";
import { SettingsButton } from "./settings-controls.tsx";
import type { SettingsSectionProps } from "./settings-section-types.ts";

const ENTRY_TEXT = {
  native: "设置入口：原生补丁生效",
  injected: "设置入口：兼容注入（补丁没匹配上）",
  waiting: "设置入口：还没打开过设置页，无法判断",
} as const;

export function DiagnosticsSettings({ player, snapshot }: SettingsSectionProps) {
  return <>
    <Field label="诊断"
      description={ENTRY_TEXT[snapshot.settingsEntry] + "。Steam 更新后如果显示兼容注入，说明官方补丁没匹配上，可以去 Github 反馈"}
      bottomSeparator="standard" />
    <Field label="系统媒体控制" description={snapshot.mprisStatus}>
      {snapshot.mprisCanReconnect && <SettingsButton onClick={() => player.reconnectMpris()}>重连</SettingsButton>}
    </Field>
    <Diagnostics player={player} snapshot={snapshot} />
  </>;
}
