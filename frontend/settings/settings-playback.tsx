import { AudioSettings, SleepSettings } from "./settings-extras.tsx";
import { Dropdown, Field, TextField, Toggle } from "millennium";
import { SettingsActions, SettingsButton } from "./settings-controls.tsx";
import { useState } from "react";
import { QUALITY_OPTIONS, qualityLabel } from "../quality/quality-player.ts";
import { sanitizeMpdSettings, type CrossfadeMode, type TransitionMode } from "./settings.ts";
import type { SettingsSectionProps } from "./settings-section-types.ts";

const BACKENDS = [
  { data: "web", label: "内嵌网页播放器" },
  { data: "mpv", label: "mpv（外部音频）" },
  { data: "mpd", label: "MPD（本机 / 远程）" },
];

export function PlaybackSettings({ player, snapshot, setSnapshot }: SettingsSectionProps) {
  const settings = snapshot.settings;
  const [mpd, setMpd] = useState(() => ({ ...settings.mpd, port: String(settings.mpd.port) }));
  const quality = snapshot.quality;
  const qualityOptions = QUALITY_OPTIONS.some(option => option.data === quality.preferred) || quality.preferred == null
    ? QUALITY_OPTIONS
    : [...QUALITY_OPTIONS, { data: quality.preferred, label: qualityLabel(quality.preferred) }];
  const commitMpd = () => {
    const next = sanitizeMpdSettings({ ...mpd, port: Number(mpd.port) });
    setMpd({ ...next, port: String(next.port) });
    setSnapshot(player.updateSettings({ mpd: next }));
  };
  return <>
    <Field label="播放后端" description={settings.playbackBackend === "mpv"
      ? "使用 mpv 输出音频，网易云网页仍用于登录、选歌和一起听。" + snapshot.mpvStatus
      : settings.playbackBackend === "mpd"
        ? "由 MPD 所在设备输出音频，网易云网页用于登录和选歌。不支持倍速。" + snapshot.mpdStatus
        : "使用网易云网页内嵌播放器；外部播放可选已安装的 mpv 或已运行的 MPD。"} bottomSeparator="standard">
      <Dropdown rgOptions={BACKENDS} selectedOption={settings.playbackBackend}
        onChange={option => setSnapshot(player.updateSettings({ playbackBackend: option.data }))} />
    </Field>
    {settings.playbackBackend === "mpv" && <>
      <Field label="优先播放已下载歌曲" description="先在当前下载目录查找歌曲，找不到时使用在线音源。仍使用网易云网页选歌和管理队列。" bottomSeparator="standard">
        <Toggle value={settings.preferLocalDownloads} onChange={preferLocalDownloads => setSnapshot(player.updateSettings({ preferLocalDownloads }))} />
      </Field>
      <Field label="过渡模式" description={settings.mpvTransitionMode === "none"
        ? "当前歌曲播完后再切换下一首，不叠加或淡化音频。"
        : settings.mpvTransitionMode === "crossfade"
          ? "让上一首逐渐淡出、下一首逐渐淡入。需要 ffmpeg，仅用于顺序播放和列表循环。"
          : "根据歌曲尾段音量选择衔接点。需要 ffmpeg，仅用于顺序播放和列表循环。"} bottomSeparator="standard">
        <Dropdown selectedOption={settings.mpvTransitionMode}
          rgOptions={[{ data: "none", label: "无" }, { data: "auto", label: "自动衔接" }, { data: "crossfade", label: "渐变过渡" }]}
          onChange={option => setSnapshot(player.updateSettings({
            mpvTransitionMode: option.data as TransitionMode,
            ...(option.data === "auto" && settings.mpvCrossfade === "off" ? { mpvCrossfade: "standard" } : {}),
          }))} />
      </Field>
      {settings.mpvTransitionMode === "auto" && <Field label="歌曲衔接" description="选择自动衔接的强度和最长淡化时间。" bottomSeparator="standard">
        <Dropdown selectedOption={settings.mpvCrossfade}
          rgOptions={[{ data: "conservative", label: "保守（最长 3 秒）" }, { data: "standard", label: "标准（最长 3.6 秒）" }, { data: "eager", label: "积极（最长 5 秒）" }]}
          onChange={option => setSnapshot(player.updateSettings({ mpvCrossfade: option.data as CrossfadeMode }))} />
      </Field>}
      {settings.mpvTransitionMode === "crossfade" && <Field label="渐变过渡时长" description="可选 1–12 秒；歌曲较短时自动缩短淡化窗口。" bottomSeparator="standard">
        <Dropdown selectedOption={settings.mpvCrossfadeSeconds}
          rgOptions={Array.from({ length: 12 }, (_, index) => ({ data: index + 1, label: String(index + 1) + " 秒" }))}
          onChange={option => setSnapshot(player.updateSettings({ mpvCrossfadeSeconds: Number(option.data) }))} />
      </Field>}
    </>}
    {settings.playbackBackend !== "mpd" && <Field label="提前预载下一首" description={settings.playbackBackend === "web"
      ? "在当前歌曲剩余约 45 秒时静音缓冲下一首，当前歌曲完整播完后由网页正常切歌。仅用于顺序播放和列表循环，缓存能否复用取决于浏览器。"
      : "无过渡模式下也可提前缓冲下一首，当前歌曲播完后再切换。需要 ffmpeg；自动衔接和渐变过渡会始终预载。"} bottomSeparator="standard">
      <Toggle value={settings.preloadNext} onChange={preloadNext => setSnapshot(player.updateSettings({ preloadNext }))} />
    </Field>}
    {settings.playbackBackend === "mpd" && <>
      <Field label="MPD 地址" description="本机默认为 127.0.0.1；也可填写局域网 / 远程主机名或 IPv6 地址。" bottomSeparator="standard">
        <TextField value={mpd.host} onChange={event => setMpd({ ...mpd, host: event.target.value })} />
      </Field>
      <Field label="MPD 端口" bottomSeparator="standard">
        <TextField mustBeNumeric value={mpd.port} onChange={event => setMpd({ ...mpd, port: event.target.value })} />
      </Field>
      <Field label="MPD Unix socket" description="可选，本机 socket 的绝对路径，支持 ~/。填写后优先使用 socket，忽略地址和端口。" bottomSeparator="standard">
        <TextField value={mpd.socket} onChange={event => setMpd({ ...mpd, socket: event.target.value })} />
      </Field>
      <Field label="MPD 密码" description="可选；保存在本机插件设置中。" bottomSeparator="standard">
        <TextField bIsPassword value={mpd.password} onChange={event => setMpd({ ...mpd, password: event.target.value })} />
      </Field>
      <Field label="MPD 连接" description="先启动 MPD 并启用 HTTP/HTTPS 输入和音频输出。远程设备需要能直接访问歌曲地址。插件只清理自己添加的歌曲，不清空原队列。" bottomSeparator="standard">
        <SettingsActions>
          <SettingsButton onClick={commitMpd}>保存并连接</SettingsButton>
          <SettingsButton onClick={() => player.reconnectMpd()}>重新连接</SettingsButton>
        </SettingsActions>
      </Field>
    </>}
    {settings.playbackBackend === "mpv" && <AudioSettings player={player} snapshot={snapshot} />}
    <Field label="下一首预载状态" description={snapshot.preloadStatus} bottomSeparator="standard" />
    <Field label="播放音质" description="播放歌曲时切换音质会短暂暂停重新加载并保留播放进度；可能需要下一首才生效" bottomSeparator="standard">
      <Dropdown rgOptions={qualityOptions} selectedOption={quality.preferred} strDefaultLabel="等待播放器"
        disabled={!quality.available || quality.updating}
        onChange={option => { player.setQuality(option.data); setSnapshot(player.snapshot()); }} />
    </Field>
    <Field label="当前实际音质" description={qualityLabel(quality.current) + "。" + quality.status + "。如果没有变化可能是没有vip或当前歌曲不支持所选音质"} bottomSeparator="standard" />
    <SleepSettings player={player} snapshot={snapshot} />
  </>;
}
