import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { switchAccount } from "./api";
import { useDataCache } from "./DataCache";
import { useI18n } from "./i18n";

/** 切换目标的最小结构：额度卡条目（AccountQuotaEntry）与账号快照（AccountMeta）均满足 */
export interface SwitchTarget {
  id: string;
  display_name: string;
}

/**
 * 账号切换共享逻辑（QuotaPanel / SummaryTab 额度卡内嵌切换用）。
 * 设置页 AccountsCard 有自己的完整实现（含捕获/重命名），不走这里。
 *
 * 流程：点「切换」→ 确认浮层（退出并重启 ZCode 属重操作）→ switchAccount
 * → 成功后刷新当前账号额度与多账号额度，卡片内短暂绿色提示；
 * ZCode 未能自动重启时提示保留在文案里。失败红字保留至下次操作。
 */
export function useAccountSwitch() {
  const { t } = useI18n();
  const { refreshQuota, refreshAccountQuotas } = useDataCache();
  const [confirming, setConfirming] = useState<SwitchTarget | null>(null);
  const [switching, setSwitching] = useState(false);
  const [notice, setNotice] = useState<
    { kind: "ok" | "err"; text: string } | null
  >(null);
  const noticeTimer = useRef<number | null>(null);

  const showNotice = useCallback((kind: "ok" | "err", text: string) => {
    setNotice({ kind, text });
  }, []);

  // 成功提示 2.5s 自动消失；失败保留到下一次操作
  useEffect(() => {
    if (notice?.kind !== "ok") return;
    noticeTimer.current = window.setTimeout(() => setNotice(null), 2500);
    return () => {
      if (noticeTimer.current != null) window.clearTimeout(noticeTimer.current);
    };
  }, [notice]);

  const request = useCallback((account: SwitchTarget) => {
    setNotice(null);
    setConfirming(account);
  }, []);

  const cancel = useCallback(() => setConfirming(null), []);

  const confirm = useCallback(async () => {
    const target = confirming;
    if (!target) return;
    setSwitching(true);
    setNotice(null);
    try {
      const out = await switchAccount(target.id);
      refreshQuota();
      refreshAccountQuotas();
      showNotice(
        "ok",
        out.zcode_relaunched
          ? t("settings.accountsSwitched", { name: out.switched_to })
          : t("settings.accountsSwitched", { name: out.switched_to }) +
              t("settings.accountsRelaunchFail")
      );
      setConfirming(null);
    } catch (e) {
      showNotice("err", String(e));
      setConfirming(null);
    } finally {
      setSwitching(false);
    }
  }, [confirming, refreshQuota, refreshAccountQuotas, showNotice, t]);

  return {
    /** 待确认的目标账号（非空时渲染确认浮层） */
    confirming,
    request,
    cancel,
    confirm,
    switching,
    notice,
  };
}

/** #root 的 --ui-scale 缩放系数：getBoundingClientRect 是物理坐标，
 *  style.top 等样式是逻辑坐标，换算时除回 scale（解析失败按 1 处理）。 */
function uiScale(): number {
  try {
    const v = parseFloat(
      getComputedStyle(document.getElementById("root") ?? document.body).getPropertyValue(
        "--ui-scale"
      )
    );
    return Number.isFinite(v) && v > 0 ? v : 1;
  } catch {
    return 1;
  }
}

/** 切换确认浮层：只盖所在卡片（卡片需 relative）的小弹层——白底直接填满
 *  卡片（圆角跟随卡片、不露遮罩）；切换会退出并重启 ZCode，属不可逆重操作，
 *  确认键红色浅底 + 红字。被覆盖的卡片可能比视口高（Z.ai 多账号额度卡）：
 *  打开那一刻把确认内容定位到卡片在视口内的可见区顶部（卡片完整可见时
 *  仍垂直居中），标题和按钮不用滚动就在视口里。 */
export function SwitchConfirmOverlay({
  account,
  switching,
  onConfirm,
  onCancel,
}: {
  account: SwitchTarget;
  switching: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const coverRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  // 挂载绘制前定位一次（无闪烁）：可见区的上沿取最近的滚动容器
  // （.panel-body——标签行 / 时间范围行盖在滚动区上方约 95px，用窗口顶会把
  // 确认内容放到页头底下），找不到时退回窗口；确认框放在可见区上沿下方
  // 12px，并夹在卡片内边距范围内（放不下时贴上沿、由 fillcover 内部滚动）。
  // 卡片完整落在可见区内时仍垂直居中（视觉同删除/重置等矮卡确认）。
  useLayoutEffect(() => {
    const cover = coverRef.current;
    const inner = innerRef.current;
    if (!cover || !inner) return;
    const scale = uiScale();
    const rect = cover.getBoundingClientRect();
    const scroller = cover.closest<HTMLElement>(".panel-body");
    const refTop = scroller ? scroller.getBoundingClientRect().top : 0;
    const refBottom = scroller
      ? scroller.getBoundingClientRect().bottom
      : window.innerHeight;
    const h = inner.offsetHeight / scale;
    const fullyVisible = rect.top >= refTop && rect.bottom <= refBottom;
    if (fullyVisible) {
      inner.style.top = `${(rect.height / scale - h) / 2}px`;
      return;
    }
    const offTop = (Math.max(rect.top, refTop) - rect.top) / scale;
    const maxTop = Math.max(rect.height / scale - h - 12, 12);
    inner.style.top = `${Math.min(Math.max(offTop + 12, 12), maxTop)}px`;
  }, []);
  return (
    <div ref={coverRef} className="p-fillcover">
      <div ref={innerRef} className="p-fillcover__inner">
        <div className="p-fillcover__title">
          {t("settings.accountsConfirmTitle")}
        </div>
        <p className="p-fillcover__text">
          {t("settings.accountsConfirmDesc", { name: account.display_name })}
        </p>
        <div className="p-fillcover__acts">
          <button
            onClick={onCancel}
            disabled={switching}
            className="btn-secondary p-fillcover__btn"
          >
            {t("common.cancel")}
          </button>
          <button
            onClick={onConfirm}
            disabled={switching}
            className="btn-danger-soft p-fillcover__btn"
          >
            {switching
              ? t("settings.accountsSwitching")
              : t("settings.accountsSwitch")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 卡片内嵌的小切换按钮（非当前账号行用） */
export function SwitchAccountButton({
  onClick,
  disabled,
}: {
  onClick: () => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="p-mini-btn disabled:opacity-40 disabled:cursor-not-allowed"
    >
      {t("settings.accountsSwitch")}
    </button>
  );
}
