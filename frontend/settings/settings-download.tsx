import { DownloadTasks } from "./settings-extras.tsx";
import { Dropdown, Field, TextField } from "millennium";
import { useState } from "react";
import { QUALITY_OPTIONS } from "../quality/quality-player.ts";
import type { SettingsSectionProps } from "./settings-section-types.ts";

export function DownloadSettings({ player, snapshot, setSnapshot }: SettingsSectionProps) {
  const settings = snapshot.settings;
  const [directory, setDirectory] = useState(settings.downloadDirectory);
  const [nameTemplate, setNameTemplate] = useState(settings.downloadNameTemplate);
  const commitDirectory = () => {
    const trimmed = directory.trim();
    if (trimmed === settings.downloadDirectory) return;
    setSnapshot(player.updateSettings({ downloadDirectory: trimmed }));
    setDirectory(trimmed);
  };
  const commitNameTemplate = () => {
    const trimmed = nameTemplate.trim();
    if (trimmed === settings.downloadNameTemplate) return;
    setSnapshot(player.updateSettings({ downloadNameTemplate: trimmed }));
    setNameTemplate(trimmed);
  };
  return <>
    <Field label="下载音质" description="下载当前歌曲时用的音质，和上面的播放音质互不影响。账号没vip或歌曲没版权时可能拿不到所选档位" bottomSeparator="standard">
      <Dropdown rgOptions={QUALITY_OPTIONS} selectedOption={settings.downloadQuality} strDefaultLabel="等待播放器"
        onChange={option => setSnapshot(player.updateSettings({ downloadQuality: option.data }))} />
    </Field>
    <Field label="下载目录" description="留空则存到 ~/Music/网易云音乐，可以填 ~ 开头的路径。改完按回车或点到别处保存" bottomSeparator="standard">
      <TextField value={directory} onChange={event => setDirectory(event.target.value)} onBlur={commitDirectory}
        onKeyDown={event => { if (event.key === "Enter") commitDirectory(); }} />
    </Field>
    <Field label="下载命名模板" description="保存文件的名字，可用 {title} {artist} {album}。改完按回车或点到别处保存" bottomSeparator="standard">
      <TextField value={nameTemplate} onChange={event => setNameTemplate(event.target.value)} onBlur={commitNameTemplate}
        onKeyDown={event => { if (event.key === "Enter") commitNameTemplate(); }} />
    </Field>
    <DownloadTasks player={player} snapshot={snapshot} />
  </>;
}
