/** 账号脱敏（纯函数，供悬浮窗额度卡与单测复用）：只保留首 2 尾 1 个字符。 */
export function maskAccountText(raw: string): string {
  const t = (raw ?? "").trim();
  if (!t) return "";
  const chars = Array.from(t);
  if (chars.length <= 3) return "•••";
  return `${chars.slice(0, 2).join("")}…${chars[chars.length - 1]}`;
}
