// 只接受一个字体族名。手动输入和本机字体列表共用这套规则。
export function fontFamilyName(value: unknown): string {
  if (typeof value !== "string") return "";
  const name = value.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  return name.length <= 128 && !/[\x00-\x1f\x7f,;{}<>]/.test(name) ? name : "";
}

/** 字体名始终作为 CSS 字符串使用，空值保留调用方的原始字体栈。 */
export function fontStack(value: string, fallback: string): string {
  const name = fontFamilyName(value);
  return name ? JSON.stringify(name) + ", " + fallback : fallback;
}

export function parseFontList(result: unknown): string[] {
  if (typeof result !== "string") return [];
  const families = new Map<string, string>();
  for (const line of result.split("\n")) {
    const name = fontFamilyName(line);
    const key = name.toLowerCase();
    if (name && !families.has(key)) families.set(key, name);
  }
  return [...families.values()].sort(new Intl.Collator("zh-CN", { numeric: true }).compare);
}
