import { Dropdown, Field, TextField, Toggle } from "millennium";
import { useState } from "react";
import { SettingsButton } from "./settings-controls.tsx";
import { IDENTITY_LABELS, IDENTITY_VARIANTS, type IdentityVariant } from "../together/identity-player.ts";
import { sanitizeUnblockSources } from "../unblock/sources.ts";
import type { SettingsSectionProps } from "./settings-section-types.ts";

function identityText(identity: SettingsSectionProps["snapshot"]["together"]["identity"]): string {
  if (!identity.ok) return identity.note || "还没读到页面身份";
  const who = "APP_CONF 上报 os=" + identity.os + " / appver=" + identity.appver + " / osver=" + identity.osver;
  const keys = Object.keys(identity.cookie).sort();
  const wire = keys.length ? keys.map(key => key + "=" + identity.cookie[key]).join(" / ")
    : "没读到 cookie（页面还没写，或者被 HttpOnly 挡住了）";
  return who + "；实际发出去的 cookie：" + wire + "。只影响一起听建房时报出去的客户端版本，不影响播放和下载；但这确实是假报身份，有账号风控风险";
}

export function AdvancedSettings({ player, snapshot, setSnapshot }: SettingsSectionProps) {
  const settings = snapshot.settings;
  const together = snapshot.together;
  const [unblockSources, setUnblockSources] = useState(settings.unblockSources.join(", "));
  const commitUnblockSources = () => {
    const sources = sanitizeUnblockSources(unblockSources.split(/[,，\s]+/).filter(Boolean));
    setUnblockSources(sources.join(", "));
    if (sources.join(",") !== settings.unblockSources.join(",")) setSnapshot(player.updateSettings({ unblockSources: sources }));
  };
  return <>
    <Field label="UnblockNeteaseMusic（实验性）" description="仅 Linux：网页点击灰歌、外部播放和下载在官方无地址或仅有试听时尝试其他音源。需要 Node.js 22+。" bottomSeparator="standard">
      <Toggle value={settings.unblockEnabled} onChange={unblockEnabled => setSnapshot(player.updateSettings({ unblockEnabled }))} />
    </Field>
    {settings.unblockEnabled && <>
      <Field label="解灰音源顺序" description="按填写顺序匹配，用逗号分隔。可选 kuwo（酷我）、kugou（酷狗）、bodian（波点）、bilibili（音频）、bilivideo（视频）。按回车或移开焦点保存；实际版本和音质取决于音源。" bottomSeparator="standard">
        <TextField value={unblockSources} onChange={event => setUnblockSources(event.target.value)}
          onBlur={commitUnblockSources} onKeyDown={event => { if (event.key === "Enter") commitUnblockSources(); }} />
      </Field>
      <Field label="解灰服务" description={snapshot.unblockStatus} bottomSeparator="standard">
        <SettingsButton onClick={() => player.checkUnblock()}>检测连接</SettingsButton>
      </Field>
    </>}
    <Field label="一起听身份" description={identityText(together.identity)} bottomSeparator="standard">
      <Dropdown rgOptions={IDENTITY_VARIANTS.map(variant => ({ data: variant, label: IDENTITY_LABELS[variant] }))}
        selectedOption={together.identityVariant} strDefaultLabel="等待播放器" disabled={!together.supported}
        onChange={option => { player.setTogetherIdentityVariant(option.data as IdentityVariant); setSnapshot(player.snapshot()); }} />
    </Field>
  </>;
}
