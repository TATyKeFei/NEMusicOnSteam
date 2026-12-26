import { Dropdown, Field, TextField, ffi } from "millennium";
import { useEffect, useState } from "react";
import type { PlayerController } from "../player/player.ts";
import { fontFamilyName, fontStack, parseFontList } from "./fonts.ts";
import { SettingsActions, SettingsButton } from "./settings-controls.tsx";
import type { PlayerSettings } from "./settings.ts";

const listFonts = ffi<[], string>("list_fonts");
type FontOption = { data: string; label: string };

function FontField({ label, value, preview, options, onChange }: {
  label: string;
  value: string;
  preview: string;
  options: FontOption[] | null;
  onChange: (font: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const input = draft ?? value;
  const name = fontFamilyName(input);
  const invalid = Boolean(input.trim() && !name);
  const save = (font: string) => {
    setDraft(null);
    if (font !== value) onChange(font);
  };
  const commit = () => { if (draft !== null && !invalid) save(name); };

  return <Field label={label} childrenLayout="below" bottomSeparator="standard">
    <div style={{ width: "100%", minWidth: 0 }}>
      <SettingsActions>
        <div style={{ flex: "1 1 190px", minWidth: 0 }}>
          <TextField aria-label={label + "名称"} value={input} tooltip="输入字体名称，留空使用默认字体" onChange={event => setDraft(event.target.value)}
            onBlur={commit} onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") commit();
              if (event.key === "Escape") setDraft(null);
            }} />
        </div>
        {options && options.length > 0 && <Dropdown menuLabel={label} rgOptions={options} selectedOption={value}
          strDefaultLabel="本机字体" renderButtonValue={() => "本机字体"} onChange={option => save(option.data)} />}
        <SettingsButton disabled={!input && !value} onClick={() => save("")}>恢复默认</SettingsButton>
      </SettingsActions>
      <div style={{ marginTop: 8, lineHeight: 1.6 }}>
        {invalid ? <span role="alert">请输入一个字体名称，最多 128 个字符。</span> : <>
          <span style={{ fontSize: 12, marginRight: 12, opacity: 0.7 }}>{name ? "预览" : "默认字体预览"}</span>
          <span style={{ fontFamily: fontStack(name, '"Microsoft YaHei", Arial, sans-serif'), fontSize: 16 }}>{preview}</span>
        </>}
      </div>
    </div>
  </Field>;
}

export function FontSettings({ player, settings }: { player: PlayerController; settings: PlayerSettings }) {
  const [options, setOptions] = useState<FontOption[] | null>(null);
  useEffect(() => {
    let active = true;
    listFonts().then(parseFontList).catch((): string[] => []).then(names => {
      if (active) setOptions(names.map(data => ({ data, label: data })));
    });
    return () => { active = false; };
  }, []);

  return <>
    <div style={{ margin: "10px 12px", fontSize: 13, lineHeight: 1.5 }}>
      {options === null ? "正在读取本机字体…" : options.length ? "从本机字体中选择，或手动输入字体名称。" : "未能读取本机字体列表，可手动输入字体名称。"}
      按回车或移开焦点保存。设置同时应用于网易云和顶部歌曲面板。
    </div>
    <FontField label="界面字体" value={settings.uiFont} options={options} preview="我的音乐 · Music 123"
      onChange={uiFont => player.updateSettings({ uiFont })} />
    <FontField label="歌词字体" value={settings.lyricsFont} options={options} preview="窗外的雨停了 · After the rain"
      onChange={lyricsFont => player.updateSettings({ lyricsFont })} />
  </>;
}
