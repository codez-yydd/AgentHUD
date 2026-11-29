/**
 * 面板粘滞的条件开关：active 为 true 期间面板不因失焦而隐藏。
 *
 * 场景：录入凭证时要切到浏览器 / 密码管理器复制 API Key，未置顶的面板
 * 一失焦就被隐藏（lib.rs 的 on_window_event），表单与已输入内容随之丢失。
 * 凭证表单打开期间置粘滞（等价于临时置顶），关闭后对称复位，恢复默认的
 * 「失焦即隐藏」。
 *
 * 为什么必须对称（置位 / 复位成对）：set_panel_sticky 是全局单 bool（内存
 * 标志，不按调用方计数）——只置位不复位会让面板**永久**失去失焦隐藏。
 * 因此 cleanup 里必须回写 false；而 active=false 时本 effect 不注册任何
 * 清理，避免卸载时误清其他粘滞持有方的标志（皮肤页 ThemePanel /
 * SkinStandalonePanel 也是页面级粘滞用户：挂载置 true、卸载对称置 false）。
 *
 * 互斥前提：本 hook 的使用方（凭证卡表单 / 添加服务表单）打开时 scrim 盖住
 * 整个面板（含 tab 行），用户无法在表单打开期间切到面板的其他页面，两种
 * 置位天然不并发。Kimi OAuth 设备码流程发生在表单弹层内部的一个视图里
 * （弹层打开 = active 为 true），自然被覆盖，无需单独处理。
 *
 * 失败静默：粘滞请求失败的最坏结果是面板提前隐藏（用户重开即可），不应
 * 打断录入流程，与 ThemePanel 等既有用法的 fire-and-forget 口径一致。
 */
import { useEffect } from "react";
import { setPanelSticky } from "./api";

export function usePanelStickyWhile(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    setPanelSticky(true).catch(() => {});
    return () => {
      // 对称复位：见文件头注释（全局单 bool，泄漏 = 面板永久失去失焦隐藏）
      setPanelSticky(false).catch(() => {});
    };
  }, [active]);
}
