/**
 * 面板浮层挂载点 context：值为面板窗口根容器（App.tsx 的 .panel-shell）的
 * HTMLElement，作为「覆盖整个面板」的浮层（凭证表单 .p-dialog__scrim 等）
 * 的 createPortal 目标。
 *
 * 为什么需要它：凭证表单此前渲染在各凭证卡内部，卡片根的 relative 定位
 * 边界就是弹层（absolute inset:0）的覆盖范围——面板宽 260~420px，挤在
 * 一张卡里的表单只能在卡片内部滚动。挂到面板根后 scrim 覆盖整个面板、
 * 表单占满面板宽高，与「＋添加服务」流程（StatsPanel 根部直接渲染同一
 * 表单）观感一致。
 *
 * context 默认 null：拿不到挂载点的环境（provider 尚未挂载的首帧、或
 * 未来复用本组件的非面板宿主）由消费方回落为原地渲染，行为与改造前
 * 完全一致，不做任何兜底容器假设。
 */
import { createContext } from "react";

export const PanelOverlayContext = createContext<HTMLElement | null>(null);
