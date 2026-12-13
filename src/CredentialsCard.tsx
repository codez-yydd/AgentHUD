import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { MessageKey } from "./i18n";
import { useI18n } from "./i18n";
import type {
  CredentialKind,
  ProviderCredentialMeta,
} from "./types";
import {
  addProviderCredential,
  isCredResettableError,
  pollKimiDeviceAuth,
  removeProviderCredential,
  resetProviderCredentials,
  startKimiDeviceAuth,
  updateProviderCredential,
} from "./api";
import { useDataCache } from "./DataCache";
import {
  canAddCredential,
  disableAgentByCredential,
  isCredentialAgent,
  isDualModeAgent,
  isPurePreferenceAgent,
  localOnlyMode,
  notifyCredentialsChanged,
} from "./agentVisibility";
import { formatResetStamp } from "./format";
import { SectionCard } from "./layout";
import { BrandIcon, type BrandIconName } from "./BrandIcon";
import {
  CredentialFormFields,
  KIND_BADGE,
  PANEL_CREDENTIAL_BUTTONS,
  credentialFormTraits,
  regionLabel,
  useCredentialForm,
  type CredentialOAuthFlow,
  type CredentialRegionOption,
} from "./CredentialFormFields";
import { PanelOverlayContext } from "./panelOverlay";
import { usePanelStickyWhile } from "./usePanelStickyWhile";

// 凭证体系的共享元数据（类型徽章 / 区域选项 / OAuth 流程类型）已收进表单
// 内核模块（主窗口手动凭证区共用），这里 re-export 保持既有 import 路径不变
// （StatsPanel / AddServiceMenu 等面板内调用方零改动）
export { KIND_BADGE } from "./CredentialFormFields";
export type { CredentialOAuthFlow, CredentialRegionOption } from "./CredentialFormFields";

interface CredentialsCardProps {
  /** provider 标识（Rust 侧校验小写字母数字，对应 ~/.agenthud/credentials/<provider>.json） */
  provider: string;
  /** 该 provider 的凭证类型（决定 secret 输入引导文案） */
  kind: CredentialKind;
  /** 获取凭证的引导文案键（含去哪获取凭证的说明） */
  guideKey: MessageKey;
  /** 品牌图标（空态引导卡显示；不传则用通用钥匙图标） */
  brand?: BrandIconName;
  /** 区域选项；不传则该 provider 无区域概念，弹层不显示下拉 */
  regionOptions?: ReadonlyArray<CredentialRegionOption>;
  /** 可选模式（本地型 provider）：数据不依赖凭证，空态改为「尚未检测到本地数据」
   *  （双数据源）或「无需凭证」引导而非强引导填写。是否**允许**录入仍由静态判定
   *  canAddCredential 决定（gemini 纯本地型无入口；opencodego / minimax 双源、
   *  仍保留添加入口——没装 CLI 的用户正是靠它填 Key）。 */
  optional?: boolean;
  /** 覆盖双数据源空态提示文案（缺省 credentials.localEmptyHintDual，该文案
   *  是 OpenCode 口径；MiniMax Code 等其它双源 provider 传自己的键，
   *  避免在自家面板上出现「可安装 OpenCode CLI」的错位引导）。 */
  dualHintKey?: MessageKey;
}

/**
 * 通用凭证管理卡片：某 provider 的凭证列表 + 添加/编辑/删除。
 * 数据走 DataCache 的 credentials 缓存（掩码元数据，无明文）；操作成功后
 * 广播 credentials-changed（DataCache 失效刷新 + App 做「有凭证自动显示」）。
 * 视觉与交互对齐 AccountsCard（同一套弹层/确认样式）。
 */
export function CredentialsCard({
  provider,
  kind,
  guideKey,
  brand,
  regionOptions,
  optional = false,
  dualHintKey = "credentials.localEmptyHintDual",
}: CredentialsCardProps) {
  const { t } = useI18n();
  const { credentials, refreshCredentials } = useDataCache();
  // 面板浮层挂载点（面板根容器；null = 无 provider 的环境，表单回落原地渲染）
  const overlayHost = useContext(PanelOverlayContext);
  const entries = credentials[provider];
  const credCount = credentials[provider]?.length ?? 0;
  // 只有本地数据源可用的形态（gemini 恒真；opencodego 仅在没配 API Key 时）：
  // 空态与入口按「无需凭证」收口，避免引导用户添加一个不参与查询的凭证
  const localOnly = optional && localOnlyMode(provider, credCount > 0);
  // 能否录入凭证是静态属性（纯本地型 gemini 无凭证可录）；双数据源
  // （opencodego）即便当前走本地口径也保留入口——没装 CLI 的用户靠它拿数据
  const showAddEntry = canAddCredential(provider);
  // 本 provider 的录入表单形态（是否可切换凭证类型 / 哪些类型区分站点）
  const formTraits = credentialFormTraits(provider);

  // 首挂载加载；读取失败只提示一次（旧缓存/事件刷新静默保留旧值）
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    setLoadError(null);
    if (entries !== undefined) return;
    let active = true;
    refreshCredentials(provider).catch((e) => {
      if (active) setLoadError(t("credentials.loadFail", { msg: String(e) }));
    });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, entries === undefined]);

  // 空态「查看接入步骤」展开态（provider 切换时复位的本地 UI 态）
  const [guideExpanded, setGuideExpanded] = useState(false);
  useEffect(() => {
    setGuideExpanded(false);
  }, [provider]);

  // 弹层：添加 / 编辑 / 删除确认
  const [editing, setEditing] = useState<ProviderCredentialMeta | null>(null);
  const [adding, setAdding] = useState(false);
  const [confirmRemove, setConfirmRemove] =
    useState<ProviderCredentialMeta | null>(null);
  const [busy, setBusy] = useState(false);
  // 操作反馈：成功 flash / 失败保留
  const [flash, setFlash] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // 录入进行中（添加 / 编辑弹层打开，含弹层内的 Kimi OAuth 设备码视图）：
  // 面板置粘滞不因失焦隐藏——录 Key 要切到浏览器 / 密码管理器复制，未置顶
  // 的面板一失焦就没了；关闭弹层后对称复位，恢复默认「失焦即隐藏」
  usePanelStickyWhile(adding || editing != null);

  const showFlash = useCallback((text: string) => {
    setFlash(text);
    setTimeout(() => setFlash(null), 2000);
  }, []);

  // OAuth 网页登录流程（目前仅 kimi 提供）：成功后凭证已在后端落库，
  // 这里只负责刷新列表 + 广播（DataCache 额度补刷 / App「有凭证自动显示」）。
  // useMemo 稳定引用：api 函数为模块级导入（引用恒定），仅 provider 变化
  // 时重建——父组件每秒重渲染（时钟等）不得让轮询定时器被反复清除重建，
  // 否则 5s 轮询间隔永远等不到，授权成功无法感知。
  const oauthFlow: CredentialOAuthFlow | undefined = useMemo(
    () =>
      provider === "kimi"
        ? {
            onStart: (region) => startKimiDeviceAuth(region),
            onPoll: (sessionId) => pollKimiDeviceAuth(sessionId),
          }
        : undefined,
    [provider]
  );
  const handleOAuthSuccess = useCallback(() => {
    showFlash(t("credentials.oauthDone"));
    refreshCredentials(provider).catch(() => {});
    notifyCredentialsChanged(provider);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, refreshCredentials, showFlash, t]);

  // 添加 / 更新共用提交路径（编辑时 secret 留空 = 不变更）。
  // kind：kimi 表单内可选（OAuth 令牌 token / API Key apiKey），
  // 未提供时用卡片默认类型，其余 provider 不受影响
  const handleSubmit = async (form: {
    label: string;
    secret: string;
    region: string | null;
    kind?: CredentialKind;
  }) => {
    setBusy(true);
    setActionError(null);
    try {
      if (editing) {
        await updateProviderCredential(provider, editing.id, {
          label: form.label.trim() ? form.label : null,
          secret: form.secret.trim() ? form.secret : null,
          // 编辑弹层始终携带 region 全量值：空串 = 清除
          region: form.region ?? "",
        });
      } else {
        // 添加路径：无区域下拉的服务 region 初始为空串，原样提交会被
        // 后端判为非法区域；空串/纯空白统一提交 null（未选择）
        const trimmedRegion = form.region?.trim() ?? "";
        await addProviderCredential(
          provider,
          form.label,
          form.kind ?? kind,
          form.secret,
          trimmedRegion.length > 0 ? trimmedRegion : null
        );
      }
      showFlash(t("credentials.saved"));
      setAdding(false);
      setEditing(null);
      // 广播：DataCache 失效刷新 + App 联动「有凭证自动显示」
      notifyCredentialsChanged(provider);
    } catch (e) {
      setActionError(t("credentials.saveFail", { msg: String(e) }));
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (entry: ProviderCredentialMeta) => {
    setBusy(true);
    setActionError(null);
    try {
      await removeProviderCredential(provider, entry.id);
      setConfirmRemove(null);
      // 删除最后一条凭证（凭证型 agent）：回退该 agent 的展示偏好，
      // tab 不再因残留的「有凭证自动开启」而常驻（设置页可随时手动重开）。
      // kimi 属纯偏好控制的首批 provider（tab 承载本地 CLI 主面板），
      // 删凭证不影响其 tab 显隐（见 PURE_PREFERENCE_AGENTS）；
      // 双数据源 provider（opencodego）同理豁免：本地 opencode.db 仍在时删掉
      // API Key 不该把 tab 一起收起，故显隐交由用户与 presence 决定
      if (
        entries.length === 1 &&
        isCredentialAgent(provider) &&
        !isPurePreferenceAgent(provider) &&
        !isDualModeAgent(provider)
      ) {
        disableAgentByCredential(provider);
      }
      notifyCredentialsChanged(provider);
    } catch (e) {
      setActionError(t("credentials.saveFail", { msg: String(e) }));
    } finally {
      setBusy(false);
    }
  };

  // 凭证文件损坏自愈：原子替换损坏的文件（二次确认后执行），
  // 成功后清掉错误态并重拉列表，恢复增删改链路
  const [confirmReset, setConfirmReset] = useState(false);
  const handleReset = async () => {
    setBusy(true);
    setActionError(null);
    try {
      await resetProviderCredentials(provider);
      setConfirmReset(false);
      setLoadError(null);
      await refreshCredentials(provider);
      showFlash(t("credentials.resetDone"));
      // 文件内容已整体变化：广播让 DataCache 额度缓存与 App presence 同步
      notifyCredentialsChanged(provider);
    } catch (e) {
      setActionError(t("credentials.resetFail", { msg: String(e) }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SectionCard
      title={t("credentials.cardTitle")}
      action={
        <span className="flex items-center gap-1.5">
          {entries && entries.length > 0 && (
            <span className="num text-[11.5px] font-normal text-slate-500">
              {t("credentials.countBadge", { n: entries.length })}
            </span>
          )}
          {/* 纯本地型不提供添加入口（凭证不参与查询，避免误导）；
              双数据源（opencodego）保留入口——API Key 是没装 CLI 用户的数据来源 */}
          {showAddEntry && (
            <button
              onClick={() => {
                setAdding(true);
                setActionError(null);
              }}
              disabled={busy}
              className="p-link disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {t("credentials.add")}
            </button>
          )}
        </span>
      }
      className="relative"
    >
      {/* 空态引导：图标 + 指引 + 添加按钮（长引导文案只显示首句，完整步骤可展开） */}
      {entries !== undefined && entries.length === 0 && (
        <div className="p-credempty">
          <div className="flex items-start gap-2">
            <span className="shrink-0 mt-0.5">
              {brand ? (
                <BrandIcon brand={brand} className="h-4 w-4" />
              ) : (
                <KeyGlyph className="h-3.5 w-3.5 text-slate-600/60" />
              )}
            </span>
            <div className="min-w-0">
              <div className="p-credempty__title">
                {localOnly
                  ? t(
                      isDualModeAgent(provider)
                        ? "credentials.localEmptyTitleDual"
                        : "credentials.localEmptyTitle"
                    )
                  : t("credentials.emptyTitle")}
              </div>
              {/* 本地口径空态：纯本地型只有「无需凭证」一句；双数据源（opencodego）
                  还要给出 API Key 这条并列路径，并复用「查看接入步骤」展开完整说明 */}
              {localOnly ? (
                <>
                  <p className="p-credempty__brief">
                    {t(
                      isDualModeAgent(provider)
                        ? dualHintKey
                        : "credentials.localEmptyHint"
                    )}
                  </p>
                  {isDualModeAgent(provider) && (
                    <>
                      {guideExpanded && (
                        <p className="p-credempty__guide">{t(guideKey)}</p>
                      )}
                      <button
                        onClick={() => setGuideExpanded((v) => !v)}
                        className="p-credempty__toggle"
                      >
                        {guideExpanded
                          ? t("credentials.guideLess")
                          : t("credentials.guideMore")}
                      </button>
                    </>
                  )}
                </>
              ) : (
                <>
                  {/* 首句（去哪登录/获取）；前提条件等长尾说明收进展开区 */}
                  <p className="p-credempty__brief">
                    {t(
                      `credentials.guideBrief.${provider}` as MessageKey
                    )}
                  </p>
                  {guideExpanded && (
                    <p className="p-credempty__guide">{t(guideKey)}</p>
                  )}
                  <button
                    onClick={() => setGuideExpanded((v) => !v)}
                    className="p-credempty__toggle"
                  >
                    {guideExpanded
                      ? t("credentials.guideLess")
                      : t("credentials.guideMore")}
                  </button>
                </>
              )}
              {showAddEntry && (
                <div>
                  <button
                    onClick={() => {
                      setAdding(true);
                      setActionError(null);
                    }}
                    className="p-credempty__add"
                  >
                    {t("credentials.add")}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 凭证列表：状态点 + 备注名 + 类型/区域胶囊 + 掩码 + 更新时间 + 操作
         （行间分隔线由 .p-credrow 自画，首条上方也有一条与卡头隔开） */}
      {entries && entries.length > 0 && (
        <div>
          {entries.map((entry) => (
            <CredentialRow
              key={entry.id}
              entry={entry}
              busy={busy}
              onEdit={() => {
                setEditing(entry);
                setActionError(null);
              }}
              onRemove={() => {
                setActionError(null);
                setConfirmRemove(entry);
              }}
            />
          ))}
        </div>
      )}

      {/* 读取失败（仅首次加载失败提示，不阻塞后续操作重试） */}
      {entries === undefined && !loadError && (
        <div className="text-[11.5px] text-slate-500 py-1">
          {t("common.loading")}
        </div>
      )}
      {loadError && (
        <div className="mt-1">
          <p className="text-[11.5px] text-red-600 leading-relaxed break-words">
            {loadError}
          </p>
          {/* 自愈入口：文件损坏（JSON 解析失败等）时增删改全废，提供
              「重置凭证文件」出口（红色危险样式 + 二次确认弹层） */}
          {actionError && (
            <p className="mt-1 text-[11.5px] text-red-600 leading-relaxed break-words">
              {actionError}
            </p>
          )}
          <button
            onClick={() => {
              setActionError(null);
              if (isCredResettableError(loadError)) {
                setConfirmReset(true);
                return;
              }
              setBusy(true);
              refreshCredentials(provider)
                .then(() => notifyCredentialsChanged(provider))
                .catch((e) => setLoadError(t("credentials.loadFail", { msg: String(e) })))
                .finally(() => setBusy(false));
            }}
            disabled={busy}
            className="p-quotaerr__btn mt-1.5 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {isCredResettableError(loadError)
              ? t("credentials.resetFile")
              : t("dashboard.accounts.retry")}
          </button>
        </div>
      )}
      {flash && (
        <p className="text-[11.5px] text-emerald-500 mt-1.5 leading-relaxed break-words">
          {flash}
        </p>
      )}

      {/* 添加 / 编辑弹层：busy 期间保持挂载（表单内容不丢失），
          错误信息渲染在弹层内部提交按钮上方，不被操作遮罩盖住。
          有面板浮层挂载点时经 portal 挂到面板根（scrim 覆盖整个面板、
          表单占满面板宽高，与「＋添加服务」流程同观感——不再挤在一张
          凭证卡里内部滚动）；拿不到挂载点的环境回落原地渲染（挂在本卡
          relative 边界内，行为与改造前一致）。React 合成事件沿组件树
          冒泡，portal 不改变事件路径，本卡与上层无依赖弹层冒泡的逻辑 */}
      {(adding || editing) &&
        (() => {
          const dialog = (
            <CredentialFormDialog
              kind={kind}
              editing={editing}
              regionOptions={regionOptions}
              // 类型可选的表单（kimi：OAuth 令牌 / API Key；mimo：Cookie / API Key）
              kindSelectable={formTraits.kindSelectable}
              kindOptions={formTraits.kindOptions}
              regionKinds={formTraits.regionKinds}
              oauth={oauthFlow}
              onOAuthSuccess={handleOAuthSuccess}
              busy={busy}
              error={actionError}
              onCancel={() => {
                setAdding(false);
                setEditing(null);
              }}
              onSubmit={handleSubmit}
            />
          );
          return overlayHost ? createPortal(dialog, overlayHost) : dialog;
        })()}

      {/* 删除确认弹层（样式对齐 AccountsCard ConfirmDialog；busy 保持挂载，
          失败错误在浮层内可见） */}
      {confirmRemove && (
        <ConfirmRemoveOverlay
          name={confirmRemove.label}
          busy={busy}
          error={actionError}
          onCancel={() => setConfirmRemove(null)}
          onConfirm={() => handleRemove(confirmRemove)}
        />
      )}

      {/* 重置凭证文件确认弹层（凭证文件损坏自愈入口，红色危险键） */}
      {confirmReset && (
        <ConfirmResetOverlay
          busy={busy}
          error={actionError}
          onCancel={() => setConfirmReset(false)}
          onConfirm={() => void handleReset()}
        />
      )}

      {/* 操作进行中遮罩提示（薄层，z-40 在弹层 z-50 之下，不遮挡弹层内容；
          圆角与卡片一致 16px） */}
      {busy && (
        <div className="absolute inset-0 z-40 rounded-2xl bg-white/40 dark:bg-black/20 flex items-center justify-center">
          <span className="text-[11.5px] text-slate-500">
            {t("common.saving")}
          </span>
        </div>
      )}
    </SectionCard>
  );
}

/** 单条凭证行（设计稿 .cred 的行版）：状态点 + 备注名（12.5px/600）+
 *  类型 / 区域中性胶囊 + 「编辑 / 删除」文字按钮（删除红、禁用 40%）；
 *  第二行掩码（等宽数字、可断行）+ 细分隔点 +「更新于 {time}」。
 *  行上方 1px 分隔线由 .p-credrow::before 画（首条与卡头之间也有）。 */
function CredentialRow({
  entry,
  busy,
  onEdit,
  onRemove,
}: {
  entry: ProviderCredentialMeta;
  busy: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const check = entry.lastCheck;
  // 状态点：ok 绿 / error 红 / 未校验灰
  const dotColor = !check
    ? "color-mix(in srgb, var(--p-text-3) 55%, transparent)"
    : check.status === "ok"
      ? "var(--p-ok)"
      : "var(--p-danger)";
  const checkTitle = !check
    ? t("credentials.notChecked")
    : check.status === "ok"
      ? t("credentials.checkOk")
      : `${t("credentials.checkFail")}${check.message ? `：${check.message}` : ""}`;
  const kindKey = (KIND_BADGE[entry.kind] ?? KIND_BADGE.apiKey).key;

  return (
    <div className="p-credrow">
      <div className="p-credrow__top">
        <span
          className="p-credrow__dot"
          style={{ background: dotColor }}
          title={checkTitle}
        />
        <span className="p-credrow__name">{entry.label}</span>
        {/* 类型 / 区域：中性胶囊，不再按类型着色 */}
        <span className="p-chip">{t(kindKey)}</span>
        {entry.region && (
          <span className="p-chip">{regionLabel(entry.region, t)}</span>
        )}
        <span className="p-credrow__acts">
          <button
            onClick={onEdit}
            disabled={busy}
            className="p-credrow__edit transition-colors"
          >
            {t("credentials.edit")}
          </button>
          <button
            onClick={onRemove}
            disabled={busy}
            className="p-credrow__remove transition-colors"
          >
            {t("common.delete")}
          </button>
        </span>
      </div>
      <div className="p-credrow__sub">
        <span className="p-credrow__mask num" title={checkTitle}>
          {entry.maskedSecret}
        </span>
        <i aria-hidden />
        <span className="p-credrow__when">
          {t("credentials.updatedAt", {
            time: formatResetStamp(entry.updatedAt),
          })}
        </span>
      </div>
    </div>
  );
}

/** 添加 / 编辑弹层外壳（悬浮窗形态：.p-dialog__scrim + .p-dialog 全卡/
 *  全面板浮层）。字段、校验、提交与 OAuth 设备码流程抽在
 *  CredentialFormFields.useCredentialForm（主窗口手动凭证区共用同一内核，
 *  悬浮窗继续套本外壳），本组件只负责标题、滚动容器、按钮区与收起校准。
 *  busy 期间保持挂载：按钮禁用 + 进行中文案，label/secret 等表单内部
 *  state 不因卸载丢失；失败错误渲染在提交按钮上方（弹层 z-50 在卡片
 *  操作遮罩 z-40 之上，始终可见）。
 *  导出供 StatsPanel 的「＋添加服务」入口直接复用（根元素 absolute inset-0，
 *  挂在 relative 容器内即覆盖该容器；titleText 可覆盖默认标题以显示服务名）。 */

export function CredentialFormDialog({
  kind,
  editing,
  regionOptions,
  kindSelectable = false,
  kindOptions,
  regionKinds,
  oauth,
  onOAuthSuccess,
  busy,
  error,
  titleText,
  onCancel,
  onSubmit,
}: {
  kind: CredentialKind;
  editing: ProviderCredentialMeta | null;
  regionOptions?: ReadonlyArray<CredentialRegionOption>;
  /** 添加态提供凭证类型切换（kimi：OAuth 令牌 / API Key；mimo：Cookie /
   *  API Key），提交时经 form.kind 传出；false 时按 kind 常规表单 */
  kindSelectable?: boolean;
  /** 可切换的凭证类型与「区分站点的类型」，见 credentialFormTraits */
  kindOptions?: ReadonlyArray<CredentialKind>;
  regionKinds?: ReadonlyArray<CredentialKind>;
  /** OAuth 网页登录流程（不传则无入口；仅添加态提供，编辑态语义不适用） */
  oauth?: CredentialOAuthFlow;
  /** OAuth 登录成功（凭证已在后端落库）：父组件刷新列表 + 广播联动 */
  onOAuthSuccess?: () => void;
  busy: boolean;
  error: string | null;
  /** 覆盖默认标题（不传保持「添加/编辑凭证」原行为） */
  titleText?: string;
  onCancel: () => void;
  onSubmit: (form: {
    label: string;
    secret: string;
    region: string | null;
    kind?: CredentialKind;
  }) => void;
}) {
  const { t } = useI18n();
  // 表单内核（字段 state / 校验 / 提交 / OAuth 轮询）抽在
  // CredentialFormFields.useCredentialForm，原样搬迁、行为不变
  const form = useCredentialForm({
    kind,
    editing,
    regionOptions,
    kindSelectable,
    kindOptions,
    regionKinds,
    oauth,
    onOAuthSuccess,
    busy,
    error,
    onCancel,
    onSubmit,
  });

  // 弹层标题：OAuth 视图独立标题（其余沿用添加/编辑或 titleText 覆盖）
  const dialogTitle =
    form.oauthView && !form.isEdit
      ? t("credentials.oauthTitle")
      : titleText ?? (form.isEdit ? t("credentials.edit") : t("credentials.add"));

  // 弹层收起校准：按内容自然高度分三档——
  // 1) 自然高度不足保底（280px）：去掉 min-height 按内容收起（OAuth 设备码
  //    等短内容不再底部留一大块空白）；
  // 2) 自然高度高于保底、又低于遮罩可用高度（遮罩高 − 上下各 12px）：加
  //    --fit 修饰类收起并在遮罩里垂直居中（盖住整个面板的表单不再在滚动区
  //    里空一大块）；
  // 3) 自然高度超过遮罩可用高度（盖住矮卡时可用高度很小）：保持 280px 保底
  //    撑满 + 内部滚动，按钮区吸底始终可见。
  // 量自然高度前先临时把滚动区按内容排列：滚动区被 flex 拉伸时
  // scrollHeight 反映的是拉伸后的高度，量不出真实内容高度。CSS 的
  // min-height: 280px 是默认值，这里用内联样式覆盖；每次渲染后校准（OAuth
  // 阶段、凭证类型切换、报错出现 / 消失都会改变内容高度），开销可忽略。
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    const scroll = dlg.querySelector<HTMLElement>(".p-dialog__scroll");
    if (!scroll) {
      dlg.style.minHeight = "";
      dlg.classList.remove("p-dialog--fit");
      return;
    }
    const prevFlex = scroll.style.flex;
    scroll.style.flex = "0 0 auto";
    const natural =
      scroll.scrollHeight +
      32 /* 弹层上下内边距 */ +
      20 /* 两个 gap */ +
      (dlg.querySelector<HTMLElement>(".p-dialog__title")?.offsetHeight ?? 0) +
      (dlg.querySelector<HTMLElement>(".p-dialog__acts")?.offsetHeight ?? 0);
    scroll.style.flex = prevFlex;
    // 遮罩可用高度 = 遮罩高 − 上下各 12px（与 .p-dialog 的 inset 一致）；
    // 量不到遮罩时按不可收起处理，走撑满分支
    const scrimH = dlg.parentElement?.clientHeight ?? 0;
    const avail = scrimH > 0 ? scrimH - 24 : 0;
    if (natural < avail) {
      dlg.style.minHeight = "0";
      dlg.classList.add("p-dialog--fit");
    } else {
      dlg.style.minHeight = "";
      dlg.classList.remove("p-dialog--fit");
    }
  });

  return (
    <div className="p-dialog__scrim">
      <div ref={dialogRef} className="p-dialog">
        <div className="p-dialog__title">{dialogTitle}</div>

        {form.oauthView && !form.isEdit ? (
          <div className="p-dialog__scroll">
            <CredentialFormFields
              cls="p-dialog"
              btn={PANEL_CREDENTIAL_BUTTONS}
              form={form}
            />
          </div>
        ) : (
        <>
        <div className="p-dialog__scroll">
          <CredentialFormFields
            cls="p-dialog"
            btn={PANEL_CREDENTIAL_BUTTONS}
            form={form}
          />
        </div>

        <div className="p-dialog__acts">
          <button
            onClick={onCancel}
            disabled={busy}
            className={PANEL_CREDENTIAL_BUTTONS.secondary}
          >
            {t("common.cancel")}
          </button>
          <button
            disabled={!form.valid || busy}
            onClick={form.submit}
            className={PANEL_CREDENTIAL_BUTTONS.primary}
          >
            {busy ? t("common.saving") : t("common.confirm")}
          </button>
        </div>
        </>
        )}
      </div>
    </div>
  );
}

/** 删除确认弹层（红色确认键；busy 保持挂载，失败错误在浮层内可见）。
 *  只盖一张凭证卡的小弹层：白底直接填满卡片（圆角跟随卡片、不露遮罩），
 *  危险操作确认键红实底。 */
function ConfirmRemoveOverlay({
  name,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  name: string;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="p-fillcover">
      <div className="p-fillcover__inner">
        <div className="p-fillcover__title">
          {t("credentials.deleteTitle")}
        </div>
        <p className="p-fillcover__text">
          {t("credentials.deleteConfirm", { name })}
        </p>
        {error && (
          <p className="p-dialog__err p-dialog__err--block">
            {error}
          </p>
        )}
        <div className="p-fillcover__acts">
          <button
            onClick={onCancel}
            disabled={busy}
            className="btn-secondary p-fillcover__btn"
          >
            {t("common.cancel")}
          </button>
          <button
            onClick={onConfirm}
            disabled={busy}
            className="btn-danger p-fillcover__btn"
          >
            {busy ? t("common.deleting") : t("common.delete")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 重置凭证文件确认弹层（样式对齐 ConfirmRemoveOverlay；busy 保持挂载，
 *  失败错误在浮层内可见） */
function ConfirmResetOverlay({
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="p-fillcover">
      <div className="p-fillcover__inner">
        <div className="p-fillcover__title">
          {t("credentials.resetTitle")}
        </div>
        <p className="p-fillcover__text">
          {t("credentials.resetConfirm")}
        </p>
        {error && (
          <p className="p-dialog__err p-dialog__err--block">
            {error}
          </p>
        )}
        <div className="p-fillcover__acts">
          <button
            onClick={onCancel}
            disabled={busy}
            className="btn-secondary p-fillcover__btn"
          >
            {t("common.cancel")}
          </button>
          <button
            onClick={onConfirm}
            disabled={busy}
            className="btn-danger p-fillcover__btn"
          >
            {busy ? t("common.saving") : t("credentials.resetFile")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 通用钥匙图标（无品牌图标的 provider 空态用） */
function KeyGlyph({ className = "" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      <circle cx="7.5" cy="15.5" r="4.5" />
      <path d="m10.8 12.2 8.2-8.2M16 3l3 3M13 6l3 3" />
    </svg>
  );
}
