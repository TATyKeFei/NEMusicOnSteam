import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fontFamilyName, fontStack, parseFontList } from "./fonts.ts";

describe("字体名称与本机列表", () => {
  it("保留空格、中文和撇号，允许输入带引号的字体名", () => {
    assert.equal(fontFamilyName(' "思源黑体 SC" '), "思源黑体 SC");
    assert.equal(fontStack("O'Brien Sans", "Arial, sans-serif"), '"O\'Brien Sans", Arial, sans-serif');
    assert.equal(fontStack("", "Arial, sans-serif"), "Arial, sans-serif");
  });

  it("拒绝超长名称、多个字体、控制字符及样式代码", () => {
    for (const value of [null, 1, {}, "  ", "x".repeat(129), "first,second", "a\nb", "a\x00b", '";}body{', "</style>"]) {
      assert.equal(fontFamilyName(value), "");
    }
  });

  it("按字体族去重和排序，忽略无法使用的记录", () => {
    assert.deepEqual(parseFontList("Font 10\r\n Font 2 \n\nfont 2\nFont 10\nbad;input\n"), ["Font 2", "Font 10"]);
    assert.deepEqual(parseFontList("思源宋体\n思源宋体\n"), ["思源宋体"]);
    assert.deepEqual(parseFontList(null), []);
    assert.deepEqual(parseFontList(""), []);
  });
});
