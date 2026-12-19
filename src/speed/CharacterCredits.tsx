import { openUrl } from "@tauri-apps/plugin-opener";
import catalog from "../../src-tauri/src/speed_hud/catalog.json";
import type { SpeedCharacterPack } from "./types";
import "./characterCredits.css";

type Locale = "zh" | "en";
type Credit = Pick<SpeedCharacterPack, "artist" | "license">;
const repository = "https://github.com/zoefix/agent-speed";
const gallery = "https://genderswapai.com/zh-CN/ai-gijinka";
const cc = "https://creativecommons.org/licenses/by-nc-sa/4.0/";
const permission = "Illustration by ZipZipPipe, used with the artist's permission.";

// Never infer the artist or license of a user pack from its vendor or id.
export function libraryRows(packs: SpeedCharacterPack[], entries: typeof catalog = catalog, protectedIds: string[] = []) {
  const installed = packs.map(pack => {
    const entry = pack.origin === "agenthud" && !protectedIds.includes(pack.id)
      ? entries.find(e => e.id === pack.id && e.version === pack.packVersion) : null;
    return { pack, credit: entry ?? pack, entry: null };
  });
  const pending = entries.filter(entry => !packs.some(p => p.origin === "agenthud" && p.id === entry.id))
    .map(entry => ({ pack: null, credit: entry, entry }));
  return [...installed, ...pending];
}

function CreditLink({ url, children }: { url: unknown; children: string }) {
  let href: string;
  try {
    const link = new URL(typeof url === "string" ? url : "");
    if (link.protocol !== "https:" || link.username || link.password) return <>{children}</>;
    href = link.href;
  } catch {
    return <>{children}</>;
  }
  return <a className="character-credit-link" href={href} target="_blank" rel="noopener noreferrer"
    onClick={event => {
      event.preventDefault();
      void openUrl(href).catch(() => window.open(href, "_blank", "noopener,noreferrer"));
    }}>{children}</a>;
}

export function CharacterCredit({ credit, locale, upstream }: {
  credit: Credit; locale: Locale; upstream: boolean;
}) {
  const zh = locale === "zh";
  const { artist, license } = credit;
  const rawName = typeof artist === "string" ? artist : typeof artist?.name === "string" ? artist.name : "";
  const url = typeof artist === "object" ? artist?.url : null;
  const [name, original] = rawName.split(/\s*\(original character: (.+)\)$/i);
  const ccNotice = license?.startsWith("CC BY-NC-SA 4.0 (" + cc + ")");
  const known = (upstream && license === permission) || ccNotice;
  return <>
    {name && <span className="character-credit">{zh ? "画师：" : "Artist: "}
      <CreditLink url={url}>{name}</CreditLink></span>}
    {original && <span className="character-credit">{zh ? "原角色作者：" : "Original character: "}{original}</span>}
    {ccNotice && <span className="character-credit">
      <CreditLink url={cc}>CC BY-NC-SA 4.0 ↗</CreditLink>
    </span>}
    {known && license ? <details className="character-license">
      <summary>{license === permission
        ? (zh ? "上游声明经画师许可使用" : "Artist permission stated by Agent Speed")
        : (zh ? "查看角色包授权原文" : "Original pack notice")}</summary>
      <p>{license}</p>
    </details> : <span className="character-license">
      {license ? (zh ? "授权声明：" : "License: ") + license : (zh ? "角色包未注明授权" : "No license specified")}
    </span>}
  </>;
}

export function CharacterThanks({ locale, compact = false }: { locale: Locale; compact?: boolean }) {
  const zh = locale === "zh";
  return <div className="character-thanks">
    <p>{zh ? "感谢 " : "Thanks to "}<CreditLink url={gallery}>ZipZipPipe</CreditLink>
      {zh ? " 绘制 AI 娘，感谢 zoefix 的 " : " for the illustrations and to zoefix’s "}
      <CreditLink url={repository}>Agent Speed</CreditLink>
      {zh ? " 提供角色包、动画实现和测速参考。" : " for the packs, animation code and speed measurement reference."}
    </p>
    {!compact && <p>{zh ? "DeepSeek 娘由上善无形原创，插画由 ZipZipPipe 绘制，角色包标注 " :
      "The DeepSeek character was designed by 上善无形 and illustrated by ZipZipPipe. Its pack specifies "}
      <CreditLink url={cc}>CC BY-NC-SA 4.0</CreditLink>{zh ? "。首批收录的另外 16 个角色包注明 Agent Speed 经画师许可使用。各包的原始声明可在桌面速度悬浮窗设置中查看。" :
      ". The other 16 original packs state that Agent Speed uses the illustrations with the artist’s permission. See Desktop speed overlay settings for each original notice."}</p>}
    <CreditLink url={zh ? "https://gitee.com/codezwx/AI-Character-Packs" : "https://github.com/codezwx/AI-Character-Packs"}>{zh ? "角色资源库 ↗" : "Character repository ↗"}</CreditLink>
  </div>;
}
