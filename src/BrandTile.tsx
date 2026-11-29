import type { JSX } from "react";
import { BrandIcon, brandIconHasOwnSurface, type BrandIconName } from "./BrandIcon";

/**
 * 品牌块：品牌色实底 + 白色图形（16px 用在标签行 / 32px 用在列表 / 其它尺寸按需）。
 * 自带底色的图标（Z.ai 的圆角方块、凭证型 provider 的圆底）不再叠底色，直接用
 * 图标本身（p-tile--logo：图形铺满整块、颜色交给图标自己带）。
 *
 * 圆角与图形尺寸随 size 等比（数值照设计稿 spec/mock.css 的 .mini-tile / .tile）：
 *   圆角 = size / 16 × 4.5（16px→4.5、32px→9）；
 *   图形 = 16px→10、32px→17，中间尺寸两点线性内插（logo 型铺满整块，不缩进）。
 * 具体值写在行内 / CSS 变量上，样式见 index.css 的「品牌块」分节。
 */
export function BrandTile({
  brand,
  color,
  size = 32,
  className = "",
}: {
  brand: BrandIconName;
  /** 品牌色（AGENT_COLOR / SOURCE_META 里的 color） */
  color: string;
  size?: number;
  className?: string;
}): JSX.Element {
  const ownSurface = brandIconHasOwnSurface(brand);
  const radius = ownSurface ? 0 : (size / 16) * 4.5;
  const glyph =
    size <= 16 ? size * 0.625 : 10 + (size - 16) * 0.4375;
  return (
    <span
      className={`p-tile ${ownSurface ? "p-tile--logo" : "p-tile--glyph"} ${className}`.trim()}
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        ...(ownSurface
          ? { color }
          : { background: color, color: "#ffffff" }),
        ["--p-tile-glyph" as string]: `${glyph}px`,
      }}
    >
      <BrandIcon brand={brand} />
    </span>
  );
}
