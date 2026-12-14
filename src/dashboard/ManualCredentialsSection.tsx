/**
 * 手动凭证区（凭证与账号页区块②）：本应用自行保存的各服务凭证
 * （~/.agenthud/credentials/<provider>.json）的增删改。
 *
 * 定位：悬浮面板里各服务页底部都能录凭证，但面板窗口窄、录入时还要来回切
 * 应用（去浏览器 / 密码管理器复制 Key）。主窗口这里提供同一套能力的宽屏
 * 入口，「凭证与账号」页也因此名副其实（此前只有 ZCode 账号表 + 只读一览）。
 *
 * 复用（不另造一套）：
 * - 表单内核：CredentialFormFields.useCredentialForm（字段 / 校验 / 提交与
 *   悬浮窗同一份）。本组件只提供主窗口外壳——db-confirm 加宽版 + db-cred
 *   字段类（样式在 dashboard.css：主窗口不引 index.css，不把面板专属类带进来）；
 * - 服务清单 / 凭证类型 / 区域下拉 / 录入引导：与悬浮窗的录入入口逐一对齐
 *   （CREDENTIAL_AGENTS × canAddCredential，加各面板内提供入口的
 *   claude / cursor / zai / deepseek），引导文案复用 credentials.guide.*；
 * - 联动：增删改成功后 notifyCredentialsChanged——悬浮窗 DataCache 刷新额度
 *   缓存、两窗重探「有凭证自动显示」，与在悬浮窗里操作走同一条链路。
 *
 * 数据纪律同 AccountsPage：主窗口无 DataCache，本区自管列表（挂载拉一次、
 * 增删改后重拉）；列表只有掩码元数据，明文 secret 永不下发。
 * Kimi 添加态与悬浮窗共用设备码登录，也可手动填写 API Key / Token。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n, type MessageKey, type TFn } from "../i18n";
import { AlertBanner } from "../layout";
import { Card, Skeleton } from "./primitives";
import { kimiOAuthFlow } from "../deviceLogin";
import { DropdownMenu } from "../DropdownMenu";
import type { CredentialKind, ProviderCredentialMeta } from "../types";
import {
  addProviderCredential,
  listProviderCredentials,
  removeProviderCredential,
  updateProviderCredential,
} from "../api";
import {
  AGENT_VISIBILITY_OPTIONS,
  CREDENTIAL_AGENT_KIND,
  CREDENTIALS_CHANGED_EVENT,
  CREDENTIAL_AGENTS,
  canAddCredential,
  disableAgentByCredential,
  isCredentialAgent,
  isDualModeAgent,
  isPurePreferenceAgent,
  notifyCredentialsChanged,
} from "../agentVisibility";
import {
  KIND_BADGE,
  CredentialFormFields,
  credentialFormTraits,
  regionLabel,
  regionOptionsFor,
  useCredentialForm,
  type CredentialButtonVariants,
  type CredentialFormSubmitValue,
  type CredentialRegionOption,
} from "../CredentialFormFields";

/** 主窗口凭证表单和网页登录共用的按钮样式。 */
const DASHBOARD_CREDENTIAL_BUTTONS: CredentialButtonVariants = {
  primary: "db-btn db-btn--primary",
  secondary: "db-btn",
  mini: "db-btn db-btn--sm",
  oauthEntry: "db-btn db-btn--primary db-btn--sm",
};

/** 一个可管理的凭证服务 */
interface ServiceDef {
  id: string;
  /** 该服务的凭证类型（决定 secret 输入的引导文案与占位符） */
  kind: CredentialKind;
}

/**
 * 主窗口可管理的凭证服务 = 悬浮窗能录入的全部服务。
 * - CREDENTIAL_AGENTS 里「可录入」的那些（canAddCredential：排除纯本地型的
 *   gemini）；doubao 另行排除——它的额度查询尚未接入（GenericQuotaPanel 的
 *   NOT_YET_PROVIDERS），录了 Key 也查不出数据；
 * - 再加不在 CREDENTIAL_AGENTS 类型域、但各自面板内提供录入入口的四个：
 *   claude / cursor（凭证卡）、zai（Z.ai 页底部）、deepseek（DSH 面板余额）。
 */
function manualServices(): ServiceDef[] {
  const defs: ServiceDef[] = [];
  for (const id of CREDENTIAL_AGENTS) {
    if (id === "doubao" || !canAddCredential(id)) continue;
    defs.push({ id, kind: CREDENTIAL_AGENT_KIND[id] });
  }
  defs.push(
    { id: "claude", kind: "token" },
    { id: "cursor", kind: "cookie" },
    { id: "zai", kind: "apiKey" },
    { id: "deepseek", kind: "apiKey" }
  );
  return defs;
}

/** 服务显示名：与悬浮窗「＋添加服务」浮层同一来源（品牌名不翻译） */
function serviceName(id: string): string {
  return AGENT_VISIBILITY_OPTIONS.find((o) => o.id === id)?.label ?? id;
}

/** 服务 → 区域下拉（无区域概念的服务返回 undefined，表单不显示下拉） */
function regionOptionsOf(
  id: string,
  t: TFn
): ReadonlyArray<CredentialRegionOption> | undefined {
  // zai 的录入入口只在 Z.ai 页内、不进「＋添加服务」，故不在 REGION_PROVIDERS；
  // 它同为国内 bigmodel / 国际 z.ai 双站
  if (id === "zai") {
    return [
      { value: "cn", label: t("credentials.regionCn") },
      { value: "global", label: t("credentials.regionGlobal") },
    ];
  }
  return regionOptionsFor(id, t);
}

/** 列表的一行：某服务下的一条凭证 */
interface Row {
  service: ServiceDef;
  meta: ProviderCredentialMeta;
}

type DialogState =
  | { mode: "add"; serviceId: string }
  | { mode: "edit"; serviceId: string; meta: ProviderCredentialMeta };

export function ManualCredentialsSection() {
  const { t } = useI18n();
  const defs = useMemo(() => manualServices(), []);

  // 各服务的凭证列表与读取错误（单服务失败不拖垮其他服务）
  const [lists, setLists] = useState<Record<string, ProviderCredentialMeta[]>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<Row | null>(null);

  // 卸载后丢弃在途响应（本页可被侧栏切走）
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const loadVersion = useRef(0);
  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    const results = await Promise.all(
      defs.map((s) =>
        listProviderCredentials(s.id).then(
          (list) => ({ id: s.id, list, error: null as string | null }),
          (e) => ({ id: s.id, list: [] as ProviderCredentialMeta[], error: String(e) })
        )
      )
    );
    if (!aliveRef.current || loadVersion.current !== version) return;
    const next: Record<string, ProviderCredentialMeta[]> = {};
    const nextErrors: Record<string, string> = {};
    for (const r of results) {
      next[r.id] = r.list;
      if (r.error) nextErrors[r.id] = r.error;
    }
    setLists(next);
    setErrors(nextErrors);
    setLoading(false);
  }, [defs]);

  useEffect(() => {
    void load();
    const changed = (event: Event) => {
      if ((event as CustomEvent).detail?.remote) void load();
    };
    window.addEventListener(CREDENTIALS_CHANGED_EVENT, changed);
    return () => window.removeEventListener(CREDENTIALS_CHANGED_EVENT, changed);
  }, [load]);

  // 成功提示 2s 自动消失（与 AccountsPage 卡头 flash 同款）
  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash(null), 2000);
    return () => window.clearTimeout(timer);
  }, [flash]);

  const rows: Row[] = defs.flatMap((service) =>
    (lists[service.id] ?? []).map((meta) => ({ service, meta }))
  );
  const loadError = Object.values(errors)[0] ?? null;

  const closeDialog = useCallback(() => setDialog(null), []);

  const handleDialogSubmit = async (
    service: ServiceDef,
    form: CredentialFormSubmitValue
  ) => {
    setBusy(true);
    setActionError(null);
    try {
      if (dialog?.mode === "edit") {
        await updateProviderCredential(service.id, dialog.meta.id, {
          label: form.label.trim() ? form.label : null,
          secret: form.secret.trim() ? form.secret : null,
          // 编辑始终携带 region 全量值：空串 = 清除（与悬浮窗卡片同语义）
          region: form.region ?? "",
        });
      } else {
        // 无区域下拉的服务 region 初始为空串，原样提交会被后端判为非法区域：
        // 空串 / 纯空白统一提交 null（未选择）
        const trimmedRegion = form.region?.trim() ?? "";
        await addProviderCredential(
          service.id,
          form.label,
          form.kind ?? service.kind,
          form.secret,
          trimmedRegion.length > 0 ? trimmedRegion : null
        );
      }
      setDialog(null);
      setFlash(t("credentials.saved"));
      // 广播：悬浮窗 DataCache 刷新 + 两窗「有凭证自动显示」重探
      notifyCredentialsChanged(service.id);
      await load();
    } catch (e) {
      setActionError(t("credentials.saveFail", { msg: String(e) }));
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (row: Row) => {
    setBusy(true);
    setActionError(null);
    try {
      await removeProviderCredential(row.service.id, row.meta.id);
      setConfirmRemove(null);
      // 删到最后一条凭证：回退该服务的展示偏好，悬浮窗 tab 不再因残留的
      // 「有凭证自动开启」而常驻（与悬浮窗卡片同一套豁免：kimi 纯偏好型、
      // 含本地登录态的双数据源型 tab 显隐不随手动凭证走）
      if (
        (lists[row.service.id]?.length ?? 0) === 1 &&
        isCredentialAgent(row.service.id) &&
        !isPurePreferenceAgent(row.service.id) &&
        !isDualModeAgent(row.service.id)
      ) {
        disableAgentByCredential(row.service.id);
      }
      notifyCredentialsChanged(row.service.id);
      await load();
    } catch (e) {
      setActionError(t("credentials.saveFail", { msg: String(e) }));
    } finally {
      setBusy(false);
    }
  };

  // 「添加凭证」默认选中第一个还没有凭证的服务（常见路径少选一次）
  const defaultServiceId =
    defs.find((d) => (lists[d.id]?.length ?? 0) === 0)?.id ?? defs[0].id;

  // 弹层都关着时，操作反馈落在卡头（错误优先于成功提示）
  const inlineError = !dialog && !confirmRemove ? actionError : null;

  return (
    <>
      <Card
        className="db-manual-credentials"
        title={t("dashboard.accounts.manualTitle")}
        sub={
          loading ? undefined : t("dashboard.accounts.manualSub", { count: rows.length })
        }
        action={
          <>
            {inlineError ? (
              <span className="db-acc__error" title={inlineError}>
                {inlineError}
              </span>
            ) : flash ? (
              <span className="db-acc__flash">{flash}</span>
            ) : null}
            <button
              type="button"
              className="db-btn db-btn--primary"
              onClick={() => {
                setActionError(null);
                setDialog({ mode: "add", serviceId: defaultServiceId });
              }}
              disabled={busy}
            >
              {t("credentials.add")}
            </button>
          </>
        }
      >
        <p className="db-acc-hint">{t("dashboard.accounts.manualHint")}</p>

        {loadError && (
          <AlertBanner type="error">
            {t("dashboard.accounts.manualLoadError", { error: loadError })}{" "}
            <button
              type="button"
              className="db-btn db-btn--sm"
              disabled={loading || busy}
              onClick={() => {
                setLoading(true);
                void load();
              }}
            >
              {t("dashboard.accounts.retry")}
            </button>
          </AlertBanner>
        )}

        {loading ? (
          <Skeleton className="h-20 w-full" />
        ) : loadError && rows.length === 0 ? null : (
          <div className="db-table-wrap">
            <table className="db-table db-acc-manual">
              <thead>
                <tr>
                  <th>{t("dashboard.accounts.colSource")}</th>
                  <th>{t("credentials.label")}</th>
                  <th>{t("dashboard.accounts.colKind")}</th>
                  <th>{t("credentials.region")}</th>
                  <th>{t("dashboard.accounts.manualColSecret")}</th>
                  <th>{t("dashboard.accounts.manualColCheck")}</th>
                  <th>{t("dashboard.accounts.colOps")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="db-acc-nodata">
                      {t("dashboard.accounts.manualEmpty")}
                    </td>
                  </tr>
                ) : (
                  rows.map(({ service, meta }) => {
                    const check = meta.lastCheck;
                    return (
                      <tr key={`${service.id}:${meta.id}`}>
                        <td>{serviceName(service.id)}</td>
                        <td>{meta.label}</td>
                        <td>
                          <span className={`db-credtype db-credtype--${meta.kind}`}>
                            {t(KIND_BADGE[meta.kind].key)}
                          </span>
                        </td>
                        <td className="db-acc-time">
                          {meta.region ? (
                            regionLabel(meta.region, t)
                          ) : (
                            <span className="db-acc-nodata">—</span>
                          )}
                        </td>
                        <td className="num db-mono">{meta.maskedSecret}</td>
                        <td className="db-acc-time">
                          {!check ? (
                            <span className="db-acc-status db-acc-status--dim">
                              {t("credentials.notChecked")}
                            </span>
                          ) : check.status === "ok" ? (
                            <span
                              className="db-acc-status db-acc-status--ok"
                              title={formatDateTime(check.at)}
                            >
                              {t("credentials.checkOk")}
                            </span>
                          ) : (
                            <span
                              className="db-acc-status db-acc-status--bad"
                              title={check.message ?? undefined}
                            >
                              {t("credentials.checkFail")}
                            </span>
                          )}
                        </td>
                        <td className="db-acc-accounts__ops">
                          <button
                            type="button"
                            className="db-linkbtn"
                            onClick={() => {
                              setActionError(null);
                              setDialog({
                                mode: "edit",
                                serviceId: service.id,
                                meta,
                              });
                            }}
                            disabled={busy}
                          >
                            {t("credentials.edit")}
                          </button>
                          <button
                            type="button"
                            className="db-linkbtn db-acc-del"
                            onClick={() => {
                              setActionError(null);
                              setConfirmRemove({ service, meta });
                            }}
                            disabled={busy}
                          >
                            {t("dashboard.accounts.delete")}
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* 添加 / 编辑弹层：db-confirm 加宽版，字段区复用悬浮窗的表单内核 */}
      {dialog && (
        <CredentialDialog
          defs={defs}
          serviceId={dialog.serviceId}
          editing={dialog.mode === "edit" ? dialog.meta : null}
          busy={busy}
          error={actionError}
          onClose={closeDialog}
          onOAuthSuccess={() => {
            closeDialog();
            setFlash(t("credentials.oauthDone"));
            notifyCredentialsChanged("kimi");
            void load();
          }}
          onSubmit={(service, form) => void handleDialogSubmit(service, form)}
        />
      )}

      {/* 删除确认：破坏性操作走红键确认弹层（与账号快照删除同形态） */}
      {confirmRemove && (
        <ConfirmRemoveDialog
          name={confirmRemove.meta.label}
          busy={busy}
          error={actionError}
          onCancel={() => setConfirmRemove(null)}
          onConfirm={() => void handleRemove(confirmRemove)}
        />
      )}
    </>
  );
}

/** 本地时区绝对时间（校验时刻的 title 悬停），与 AccountsPage 同款 */
function formatDateTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(
    d.getHours()
  )}:${p(d.getMinutes())}`;
}

/**
 * 添加 / 编辑弹层外壳。添加态顶部带「服务」下拉；切换服务时字段区整块
 * 重挂（按服务 id 作 key），表单 state 随之重置——区域取值 / 凭证类型不会
 * 跨服务残留（无区域概念的服务若带着上一个服务的 "cn" 提交会被落盘）。
 * Escape 关闭、点遮罩关闭（busy 期间两者都禁用，防重复请求）。
 */
function CredentialDialog({
  defs,
  serviceId,
  editing,
  busy,
  error,
  onClose,
  onOAuthSuccess,
  onSubmit,
}: {
  defs: ServiceDef[];
  serviceId: string;
  editing: ProviderCredentialMeta | null;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onOAuthSuccess: () => void;
  onSubmit: (service: ServiceDef, form: CredentialFormSubmitValue) => void;
}) {
  const { t } = useI18n();
  const [pickedId, setPickedId] = useState(serviceId);
  const service = defs.find((d) => d.id === pickedId) ?? defs[0];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  return (
    <div
      className="db-confirm-mask"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="db-confirm db-confirm--form"
        role="dialog"
        aria-modal="true"
        aria-labelledby="db-cred-title"
      >
        <div id="db-cred-title" className="db-confirm__title">
          {editing ? t("credentials.edit") : t("credentials.add")}
          <span className="db-cred__servicename">{serviceName(service.id)}</span>
        </div>

        {!editing && (
          <label className="db-cred__field db-cred__service">
            <span className="db-cred__label">
              {t("dashboard.accounts.manualService")}
            </span>
            <DropdownMenu
              ariaLabel={t("dashboard.accounts.manualService")}
              options={defs.map((d) => ({ value: d.id, label: serviceName(d.id) }))}
              value={service.id}
              onChange={setPickedId}
              className="w-full"
            />
          </label>
        )}

        <CredentialFormBody
          key={service.id}
          service={service}
          editing={editing}
          busy={busy}
          error={error}
          onClose={onClose}
          onOAuthSuccess={onOAuthSuccess}
          onSubmit={onSubmit}
        />
      </div>
    </div>
  );
}

/** 弹层的字段区 + 按钮区：表单内核（与悬浮窗同一份）+ 该服务的录入引导 */
function CredentialFormBody({
  service,
  editing,
  busy,
  error,
  onClose,
  onOAuthSuccess,
  onSubmit,
}: {
  service: ServiceDef;
  editing: ProviderCredentialMeta | null;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onOAuthSuccess: () => void;
  onSubmit: (service: ServiceDef, form: CredentialFormSubmitValue) => void;
}) {
  const { t } = useI18n();
  // 类型可选 / 区分站点的类型：与悬浮窗同一份配置（credentialFormTraits）
  const traits = credentialFormTraits(service.id);
  const form = useCredentialForm({
    kind: service.kind,
    editing,
    regionOptions: regionOptionsOf(service.id, t),
    kindSelectable: traits.kindSelectable,
    kindOptions: traits.kindOptions,
    regionKinds: traits.regionKinds,
    oauth: service.id === "kimi" && !editing ? kimiOAuthFlow : undefined,
    onOAuthSuccess,
    busy,
    error,
    onCancel: onClose,
    onSubmit: (v) => onSubmit(service, v),
  });
  // 完整录入指引（去哪获取 Key）；键名即 provider id，与悬浮窗凭证卡同源
  const guideKey = `credentials.guide.${service.id}` as MessageKey;

  return (
    <>
      <div className="db-cred">
        <CredentialFormFields
          cls="db-cred"
          btn={DASHBOARD_CREDENTIAL_BUTTONS}
          form={form}
        />
        {!form.oauthView && <p className="db-cred__hint">{t(guideKey)}</p>}
      </div>
      {!form.oauthView && (
        <div className="db-confirm__actions">
          <button type="button" className="db-btn" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="db-btn db-btn--primary"
            disabled={!form.valid || busy}
            onClick={form.submit}
          >
            {busy ? t("common.saving") : t("common.confirm")}
          </button>
        </div>
      )}
    </>
  );
}

/** 删除确认弹层：红键确认；失败原因显示在弹层内（busy 期间保持挂载） */
function ConfirmRemoveDialog({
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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  return (
    <div className="db-confirm-mask">
      <div className="db-confirm" role="alertdialog" aria-modal="true">
        <div className="db-confirm__title">{t("credentials.deleteTitle")}</div>
        <p className="db-confirm__desc">
          {t("credentials.deleteConfirm", { name })}
        </p>
        {error && <p className="db-confirm__desc db-cred__err">{error}</p>}
        <div className="db-confirm__actions">
          <button type="button" className="db-btn" onClick={onCancel} disabled={busy}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="db-btn db-btn--danger"
            onClick={onConfirm}
            disabled={busy}
          >
            {t("common.delete")}
          </button>
        </div>
      </div>
    </div>
  );
}
