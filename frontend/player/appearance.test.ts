import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import { appearanceScript } from "./appearance.ts";

class Element {
  id = "";
  textContent = "";
}

function setup() {
  const children: Element[] = [];
  const document = {
    body: { style: { fontFamily: '"Original", sans-serif' } },
    head: { append: (element: Element) => children.push(element) },
    getElementById: (id: string) => children.find(element => element.id === id) ?? null,
    createElement: () => new Element(),
  };
  return (uiScale: number, uiFont = "", lyricsFont = "") => {
    const result = runInNewContext(appearanceScript({ uiScale, uiFont, lyricsFont }), { document });
    assert.equal(result, uiScale);
    assert.equal(children.length, 1);
    assert.equal(document.body.style.fontFamily, '"Original", sans-serif');
    return children[0].textContent;
  };
}

describe("网易云界面样式", () => {
  it("复用样式节点，默认和重置后只应用缩放", () => {
    const apply = setup();
    assert.equal(apply(1.25), "html { zoom: 1.25; }");
    const both = apply(1.25, "思源黑体", "Noto Serif CJK SC");
    assert.match(both, /zoom: 1\.25;/);
    assert.match(both, /AppEle_.*font-family: "思源黑体", var\(--nemusic-original-font\)/);
    assert.match(both, /#mod_pc_lyric_record > li\.line.*font-family: "Noto Serif CJK SC"/);
    assert.equal(apply(0.9), "html { zoom: 0.9; }");
  });

  it("单独设置界面时保留原歌词字体，单独设置歌词时不改界面字体", () => {
    const apply = setup();
    const ui = apply(1, "界面字体");
    assert.match(ui, /--nemusic-original-font: "Original", sans-serif;/);
    assert.match(ui, /#mod_pc_lyric_record.*font-family: var\(--nemusic-original-font\)/);
    const lyrics = apply(1, "", "歌词字体");
    assert.doesNotMatch(lyrics, /AppEle_|界面字体/);
    assert.match(lyrics, /LyricDisplayInnerContainer_.*font-family: "歌词字体"/);
  });

  it("以字符串传递特殊字符，不把字体名称当作脚本或样式执行", () => {
    const css = setup()(1, 'A "B" \\ C', '"; } body { color: red; /*');
    assert.ok(css.includes('"A \\"B\\" \\\\ C", var(--nemusic-original-font)'));
    assert.doesNotMatch(css, /color: red/);
  });
});
