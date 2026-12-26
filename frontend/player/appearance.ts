import { fontStack } from "../settings/fonts.ts";
import type { PlayerSettings } from "../settings/settings.ts";

// 网易云在 body 上写入原始字体，又在 AppEle 上单独指定一次。让普通文字继承，
// 保留图标和数字的专用字体。歌词只选中正文，避开贡献者、操作按钮等内容。
const UI_TEXT = 'body, [class*="AppEle_"], .cmd-dropdown, .cmd-dropdown-title, .cmd-tooltip-wrapper, .cmd-select-selection';
const LYRICS = '#mod_pc_lyric_record > li.line, [class*="LyricDisplayInnerContainer_"] .lyric > li.line, [class*="LyricWrapper_"] .textarea, .m-lycifo__content, .lyric-content';

/** 复用网页内的样式节点，页面重载、缩放和字体更新时始终应用同一份设置。 */
export function appearanceScript({ uiScale, uiFont, lyricsFont }: Pick<PlayerSettings, "uiScale" | "uiFont" | "lyricsFont">): string {
  const original = "var(--nemusic-original-font)";
  const rules = [];
  if (uiFont) rules.push(`${UI_TEXT} { font-family: ${fontStack(uiFont, original)} !important; }`);
  if (lyricsFont || uiFont) rules.push(`${LYRICS} { font-family: ${fontStack(lyricsFont, original)} !important; }`);
  return `(() => {
    const value = ${JSON.stringify(uiScale)};
    const rules = ${JSON.stringify(rules.join("\n"))};
    const id = 'nemusic-ui-scale';
    let style = document.getElementById(id);
    if (!style) {
      style = document.createElement('style');
      style.id = id;
      document.head.append(style);
    }
    const original = document.body?.style?.fontFamily || '"Microsoft YaHei", Arial, sans-serif';
    style.textContent = 'html { zoom: ' + value + '; }' +
      (rules ? '\\nbody { --nemusic-original-font: ' + original + '; }\\n' + rules : '');
    return value;
  })()`;
}
