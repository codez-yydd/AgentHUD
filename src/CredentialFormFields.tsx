/**
 * 凭证表单内核（与样式外壳无关的可复用部分）：字段、校验、提交与 OAuth
 * 设备码流程，外加凭证体系的共享元数据（类型徽章 / 区域下拉配置）。
 *
 * 组成：
 * - useCredentialForm：原 CredentialsCard.CredentialFormDialog 的全部内部
 *   state、校验派生、提交与 OAuth 轮询逻辑（行为逐行保留），供两种外壳
 *   （悬浮窗 .p-dialog 全卡/全面板弹层、主窗口 .db-cred 居中模态）共用；
 * - CredentialFormFields：字段区渲染。类名由 cls 前缀生成——悬浮窗传
 *   "p-dialog" 生成既有 p-dialog__* 类（样式零变化），主窗口传 "db-cred"
 *   在 dashboard.css 提供主窗口口径样式（不把面板专属类带进主窗口）；
 *   按钮类两窗完全不同（btn-primary/btn-secondary vs db-btn 系），经
 *   CredentialButtonVariants 注入，内核不感知窗体。
 *
 * 主窗口（AccountsPage 手动凭证区）通过本文件复用整套录入能力，且
 * REGION_PROVIDERS / regionOptionsFor 也收在这里：区域配置被 StatsPanel
 * （面板 tab 页与「＋添加服务」）与本文件的消费方共用，放在面板页组件里
 * 会让主窗口为两个导出拉进整棵面板组件树（打包耦合），故移到这个两窗
 * 都会引用的内核模块。
 */
import { useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { MessageKey } from "./i18n";
import { useI18n } from "./i18n";
import type {
  CredentialKind,
  KimiDeviceAuthInfo,
  KimiDevicePollResult,
  ProviderCredentialMeta,
} from "./types";
import { DropdownMenu } from "./DropdownMenu";

/** region 下拉选项（仅区分站点的 provider 传入；sgp = 新加坡站，目前 MiMo 用） */
export interface CredentialRegionOption {
  value: "cn" | "global" | "sgp";
  label: string;
}

/**
 * 可选的 OAuth 网页登录流程（目前仅 kimi 传入）：设备码登录的两个后端
 * 命令封装。凭证仍在后端落库（成功即已保存），前端只负责发起/轮询/展示，
 * onOAuthSuccess 通知父组件刷新凭证列表与广播联动。
 */
export interface CredentialOAuthFlow {
  /** 发起设备码登录（region 为表单当前所选区域；null/空 = 默认站） */
  onStart: (region: string | null) => Promise<KimiDeviceAuthInfo>;
  /** 单次轮询（弹层按 interval 定时调用，pending 外状态自动停止） */
  onPoll: (sessionId: string) => Promise<KimiDevicePollResult>;
}

/** 凭证类型徽章配色（sky=API Key / amber=Cookie / violet=Token）。
 *  导出供添加服务浮层（AddServiceMenu）与主窗口手动凭证区复用同一套
 *  类型徽章文案（cls 为悬浮窗视觉配色，主窗口只取 key）。 */
export const KIND_BADGE: Record<CredentialKind, { cls: string; key: MessageKey }> = {
  apiKey: { cls: "bg-sky-500/12 text-sky-700", key: "credentials.kindApiKey" },
  cookie: { cls: "bg-amber-500/12 text-amber-700", key: "credentials.kindCookie" },
  token: { cls: "bg-violet-500/12 text-violet-700", key: "credentials.kindToken" },
};

/** 区分站点的 provider：录入凭证时提供 region 下拉（与后端各模块的
 *  站点路由一致，Cookie/Key 归属站点必须匹配）。
 *  kimi 同为双站（区域决定 usages 与 OAuth 域名组）；mimo 的两个站点是
 *  中国大陆 / 新加坡（仅 Token Plan API Key 形态，见 regionOptionsFor）。 */
export const REGION_PROVIDERS: readonly string[] = [
  "kimi",
  "qoder",
  "alibaba",
  "alibabatoken",
  "minimax",
  "moonshot",
  "mimo",
];

/** provider → region 下拉选项（无区域概念的服务返回 undefined，弹层不显示）。
 *  面板 tab 页、「＋添加服务」表单与主窗口手动凭证弹层共用同一份配置。 */
export function regionOptionsFor(
  provider: string,
  t: (key: MessageKey) => string
): ReadonlyArray<CredentialRegionOption> | undefined {
  if (!REGION_PROVIDERS.includes(provider)) return undefined;
  // MiMo：中国大陆 / 新加坡两站（对齐 CodexBar 的 cn / sgp），不是国内 / 国际
  if (provider === "mimo") {
    return [
      { value: "cn", label: t("credentials.regionCn") },
      { value: "sgp", label: t("credentials.regionSgp") },
    ];
  }
  return [
    { value: "cn", label: t("credentials.regionCn") },
    { value: "global", label: t("credentials.regionGlobal") },
  ];
}

/** 区域值 → 显示文案（凭证行的区域胶囊用；未知值原样显示） */
export function regionLabel(
  region: string,
  t: (key: MessageKey) => string
): string {
  if (region === "cn") return t("credentials.regionCn");
  if (region === "global") return t("credentials.regionGlobal");
  if (region === "sgp") return t("credentials.regionSgp");
  return region;
}

/**
 * 各 provider 录入表单的形态差异（集中在这一处；悬浮窗凭证卡、「＋添加
 * 服务」表单与主窗口手动凭证弹层三处共用）：
 * - kindSelectable + kindOptions：添加态可在多种凭证类型间切换，提交时经
 *   form.kind 传出；
 * - regionKinds：仅这些凭证类型区分站点——其余类型不显示区域下拉、提交时
 *   也不带区域（避免把上一个类型的区域值带给不分站的凭证）。
 * 不返回可选项 = 该 provider 没有这项差异，按常规单类型表单处理。
 */
export function credentialFormTraits(provider: string): {
  kindSelectable: boolean;
  kindOptions?: ReadonlyArray<CredentialKind>;
  regionKinds?: ReadonlyArray<CredentialKind>;
} {
  // kimi：OAuth 令牌（设备码登录落库的 refresh_token）/ 手动 API Key，两种都分站
  if (provider === "kimi") {
    return { kindSelectable: true, kindOptions: ["token", "apiKey"] };
  }
  // mimo：浏览器 Cookie（单一域名，不分站）/ Token Plan 专用 API Key
  //（中国大陆 / 新加坡两站，对齐 CodexBar）
  if (provider === "mimo") {
    return {
      kindSelectable: true,
      kindOptions: ["cookie", "apiKey"],
      regionKinds: ["apiKey"],
    };
  }
  return { kindSelectable: false };
}

/** 提交值（添加 / 编辑共用）：kind 仅在表单提供类型切换时携带
 *  （kimi 添加态：OAuth 令牌 token / API Key apiKey）。 */
export interface CredentialFormSubmitValue {
  label: string;
  secret: string;
  region: string | null;
  kind?: CredentialKind;
}

/** 可切换凭证类型的缺省值（kimi 的既有口径：OAuth 令牌 / API Key） */
const DEFAULT_KIND_OPTIONS: ReadonlyArray<CredentialKind> = ["token", "apiKey"];

/** 外壳按钮变体：类名由窗体决定（面板 btn-primary 系 / 主窗口 db-btn 系），
 *  内核按钮位只认「主 / 次 / 小工具 / OAuth 入口」四个槽位。 */
export interface CredentialButtonVariants {
  /** 确认类主按钮 */
  primary: string;
  /** 取消类次按钮 */
  secondary: string;
  /** 小工具按钮（复制确认码） */
  mini: string;
  /** OAuth 入口小主按钮 */
  oauthEntry: string;
}

/** 悬浮窗按钮变体：与原 CredentialFormDialog 的内联类逐字一致 */
export const PANEL_CREDENTIAL_BUTTONS: CredentialButtonVariants = {
  primary: "btn-primary p-dialog__btn",
  secondary: "btn-secondary p-dialog__btn",
  mini: "p-mini-btn",
  oauthEntry: "btn-primary p-dialog__obtn",
};

/** OAuth 设备码弹层内视图阶段：starting=发起中 / waiting=等待浏览器确认
 *  （按 interval 轮询）/ success=成功 / denied / expired / error 为终态 */
type OAuthPhase =
  | "starting"
  | "waiting"
  | "success"
  | "denied"
  | "expired"
  | "error";

/**
 * 表单内核 hook：字段 state、校验派生、提交与 OAuth 设备码流程。
 * 自原 CredentialFormDialog 原样抽取（校验规则、注释与行为不变）：
 * - 添加必须填 secret；编辑留空 = 不变更；
 * - 备注 32 字上限；编辑态必须非空（update 的 label 全量语义，
 *   空串会被后端判「备注名称不能为空」而整体失败，前端直接拦截）；
 * - OAuth 轮询按 interval 定时（最小 2s），success 即时通知父组件后
 *   短暂展示成功提示再经 onCancel 关闭弹层。
 */
export function useCredentialForm({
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
  onCancel,
  onSubmit,
}: {
  kind: CredentialKind;
  editing: ProviderCredentialMeta | null;
  regionOptions?: ReadonlyArray<CredentialRegionOption>;
  /** 添加态提供凭证类型切换（kimi：OAuth 令牌 / API Key；mimo：Cookie /
   *  API Key），提交时经 form.kind 传出；false 时按 kind 常规表单，其余
   *  provider 零影响。两项通常来自 credentialFormTraits(provider) */
  kindSelectable?: boolean;
  /** 可切换的凭证类型（缺省 = OAuth 令牌 / API Key，kimi 的既有口径） */
  kindOptions?: ReadonlyArray<CredentialKind>;
  /** 仅这些凭证类型区分站点；不传 = 所有类型都显示区域下拉 */
  regionKinds?: ReadonlyArray<CredentialKind>;
  /** OAuth 网页登录流程（不传则无入口；仅添加态提供，编辑态语义不适用） */
  oauth?: CredentialOAuthFlow;
  /** OAuth 登录成功（凭证已在后端落库）：父组件刷新列表 + 广播联动 */
  onOAuthSuccess?: () => void;
  busy: boolean;
  /** 提交失败等错误（渲染在弹层内部提交按钮上方，不被遮罩盖住） */
  error: string | null;
  /** 弹层取消（OAuth 成功后的自动关闭也走这里） */
  onCancel: () => void;
  onSubmit: (form: CredentialFormSubmitValue) => void;
}) {
  const { t } = useI18n();
  const [label, setLabel] = useState(editing?.label ?? "");
  const [secret, setSecret] = useState("");
  // secret 明文显隐切换（默认掩码，小眼睛切换，防粘贴长内容时被旁观）
  const [showSecret, setShowSecret] = useState(false);
  // 编辑时初始 region：条目现值（null → ""）；添加时无默认
  const [region, setRegion] = useState<string>(editing?.region ?? "");
  const isEdit = editing != null;
  // 凭证类型（仅 kindSelectable 的添加态可切换；默认 OAuth 令牌形态）。
  // 弹层按 adding/editing 条件挂载，state 随挂载初始化，无需跟随 prop 同步
  const [credKind, setCredKind] = useState<CredentialKind>(kind);
  const showKindSwitch = !isEdit && kindSelectable;
  const kindChoices = kindOptions ?? DEFAULT_KIND_OPTIONS;
  // 区域下拉是否适用：regionKinds 限定「哪些凭证类型区分站点」（如 MiMo 仅
  // API Key 分中国大陆 / 新加坡，Cookie 单一域名）；编辑态按条目现有类型判断。
  // 不适用时不显示下拉，提交也不带区域（见 submit）
  const regionApplies =
    !regionKinds ||
    regionKinds.includes(isEdit ? (editing?.kind ?? kind) : credKind);
  const effectiveRegionOptions = regionApplies ? regionOptions : undefined;
  const trimmedSecret = secret.trim();
  // 添加必须填 secret；编辑留空 = 不变更，均合法
  const secretValid = isEdit || trimmedSecret.length > 0;
  const trimmedLabel = label.trim();
  // 备注 32 字上限；编辑态必须非空——编辑提交走 update 的 label 全量语义
  //（空串会被后端判「备注名称不能为空」而整体失败），前端在校验态直接拦截
  const labelValid = trimmedLabel.length <= 32 && (!isEdit || trimmedLabel.length > 0);
  const valid = secretValid && labelValid;
  // Secret 输入的引导跟随「当前生效的凭证类型」：类型可选的表单取当前所选
  //（token = OAuth refresh_token），否则取卡片 / 服务的默认类型
  const activeKind = showKindSwitch ? credKind : kind;
  const secretPlaceholder =
    activeKind === "cookie"
      ? t("credentials.secretPlaceholderCookie")
      : activeKind === "token"
        ? t("credentials.secretPlaceholderOauthToken")
        : t("credentials.secretPlaceholderApiKey");
  const submit = () => {
    if (valid && !busy) {
      onSubmit({
        label: trimmedLabel,
        secret: trimmedSecret,
        // 区域不适用的类型提交空串（调用方按既有语义转 null / 清除）
        region: regionApplies ? region : "",
        kind: showKindSwitch ? credKind : undefined,
      });
    }
  };

  // ===== OAuth 网页登录（设备码流程；仅 oauth 存在且添加态时可用）=====
  const [oauthView, setOauthView] = useState(false);
  const [oauthInfo, setOauthInfo] = useState<KimiDeviceAuthInfo | null>(null);
  const [oauthPhase, setOauthPhase] = useState<OAuthPhase>("starting");
  // denied/expired/error 的服务端中文原因
  const [oauthMessage, setOauthMessage] = useState<string | null>(null);
  // 发起登录时表单所选区域（设备码视图展示，提醒国际站账号先选对区域）
  const [oauthRegion, setOauthRegion] = useState<string | null>(null);
  // 确认码复制反馈：成功/失败短暂展示后回退
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");

  const startOauth = () => {
    if (!oauth) return;
    setOauthView(true);
    setOauthInfo(null);
    setOauthPhase("starting");
    setOauthMessage(null);
    setCopyState("idle");
    // 携带表单当前所选区域（无下拉 / 未选 → null = 默认站），并记录用于展示
    const trimmedRegion = region.trim();
    const effectiveRegion = trimmedRegion.length > 0 ? trimmedRegion : null;
    setOauthRegion(effectiveRegion);
    oauth
      .onStart(effectiveRegion)
      .then((info) => {
        setOauthInfo(info);
        setOauthPhase("waiting");
      })
      .catch((e) => {
        setOauthPhase("error");
        setOauthMessage(String(e));
      });
  };

  const backToForm = () => {
    // effect cleanup 会随 oauthInfo 清空停掉轮询定时器
    setOauthView(false);
    setOauthInfo(null);
    setOauthPhase("starting");
    setOauthMessage(null);
  };

  const openVerification = () => {
    if (!oauthInfo) return;
    // 优先带 user_code 的完整地址（免手输），打开失败退化为 window.open
    const url = oauthInfo.verificationUriComplete || oauthInfo.verificationUri;
    openUrl(url).catch(() => window.open(url, "_blank"));
  };

  const copyUserCode = () => {
    if (!oauthInfo) return;
    // 成功/失败均给可见反馈（失败静默会让用户误以为已复制）；定时回退
    const done = (state: "copied" | "failed") => {
      setCopyState(state);
      setTimeout(() => setCopyState("idle"), 1500);
    };
    const clipboard = navigator.clipboard;
    if (clipboard && clipboard.writeText) {
      clipboard.writeText(oauthInfo.userCode).then(
        () => done("copied"),
        () => done("failed")
      );
    } else {
      done("failed");
    }
  };

  // 设备码轮询：waiting 态按 interval（最小 2s 防误配）定时单次轮询，
  // pending 继续、其余状态终止（success 落凭证后由下方 effect 收尾）
  useEffect(() => {
    if (oauthPhase !== "waiting" || !oauthInfo || !oauth) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      oauth
        .onPoll(oauthInfo.sessionId)
        .then((result) => {
          if (cancelled) return;
          if (result.status === "pending") {
            timer = setTimeout(tick, Math.max(oauthInfo.interval, 2) * 1000);
            return;
          }
          if (result.status === "success") {
            // 凭证已落库：立即通知父组件（刷新列表 + 广播联动），不随
            // 900ms 关闭延迟——延迟窗口内的操作不应造成「已保存但 UI 不感知」
            onOAuthSuccess?.();
            setOauthPhase("success");
            return;
          }
          // denied / expired 原样呈现；其余归为 error
          setOauthPhase(
            result.status === "denied" || result.status === "expired"
              ? result.status
              : "error"
          );
          setOauthMessage(result.message ?? null);
        })
        .catch((e) => {
          if (cancelled) return;
          setOauthPhase("error");
          setOauthMessage(String(e));
        });
    };
    timer = setTimeout(tick, Math.max(oauthInfo.interval, 2) * 1000);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // onOAuthSuccess 有意不进依赖：调用方多为普通函数（每次渲染变化），
    // 列入会让定时器随渲染反复重建（H1）；回调内只用 setState 与当次值，安全
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [oauthPhase, oauthInfo, oauth]);

  // 登录成功：父组件通知已在轮询回调里即时完成，这里仅短暂展示成功提示
  // 后自动关闭弹层（success 态下操作按钮已隐藏，无需担心窗口内误操作）
  useEffect(() => {
    if (oauthPhase !== "success") return;
    const timer = setTimeout(onCancel, 900);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [oauthPhase]);

  return {
    /** 编辑态（editing != null）：外壳据此取标题与提交语义 */
    isEdit,
    /** 卡片默认凭证类型（决定 secret 引导文案；kindSelectable 时的初始值） */
    kind,
    label,
    setLabel,
    secret,
    setSecret,
    showSecret,
    toggleShowSecret: () => setShowSecret((v) => !v),
    region,
    setRegion,
    credKind,
    setCredKind,
    showKindSwitch,
    /** 可切换的凭证类型（credentialFormTraits.kindOptions，缺省 token / apiKey） */
    kindChoices,
    /** 当前生效的凭证类型（类型可选时为所选，否则为默认类型） */
    activeKind,
    valid,
    labelValid,
    secretValid,
    secretPlaceholder,
    trimmedLabel,
    submit,
    /** 提交失败等错误（渲染在提交按钮上方 / 字段区尾部） */
    error,
    busy,
    /** 实际生效的区域选项：当前凭证类型不分站时为 undefined（不显示下拉） */
    regionOptions: effectiveRegionOptions,
    oauth,
    oauthView,
    oauthInfo,
    oauthPhase,
    oauthMessage,
    oauthRegion,
    copyState,
    startOauth,
    backToForm,
    openVerification,
    copyUserCode,
  };
}

export type CredentialFormState = ReturnType<typeof useCredentialForm>;

/**
 * 字段区（不含标题 / 按钮区 / 遮罩）：OAuth 设备码视图或普通字段列表。
 * cls 为类名前缀（面板 "p-dialog" / 主窗口 "db-cred"），btn 为窗体按钮
 * 变体；所有结构性类名都由前缀生成，两窗各自的 CSS 提供样式。
 */
export function CredentialFormFields({
  cls,
  btn,
  form,
}: {
  cls: string;
  btn: CredentialButtonVariants;
  form: CredentialFormState;
}) {
  const { t } = useI18n();
  const { regionOptions } = form;

  if (form.oauthView && !form.isEdit) {
    return <OAuthDeviceView cls={cls} btn={btn} form={form} />;
  }

  return (
    <>
      {/* OAuth 网页登录入口（仅添加态且 provider 提供流程时显示；
          携带下方 region 下拉的当前值发起，设备码视图可随时返回） */}
      {!form.isEdit && form.oauth && (
        <div className={`${cls}__oauth`}>
          <div className="flex items-center justify-between gap-2">
            <span className={`${cls}__label`}>
              {t("credentials.oauthEntryTitle")}
            </span>
            {/* busy（手动提交进行中）期间同样禁用，避免与保存动作交叠 */}
            <button
              type="button"
              onClick={form.startOauth}
              disabled={form.busy}
              className={btn.oauthEntry}
            >
              {t("credentials.oauthEntryButton")}
            </button>
          </div>
          <p className={`${cls}__hint ${cls}__hint--flush`}>
            {t("credentials.oauthEntryHint")}
          </p>
        </div>
      )}

      {/* 凭证类型切换（仅 kindSelectable 的添加态显示；初始为卡片 / 服务的
          默认类型）。选项来自 credentialFormTraits：kimi = OAuth 令牌 / API Key，
          mimo = Cookie / API Key。OAuth 令牌沿用专用词条，其余取类型徽章文案 */}
      {form.showKindSwitch && (
        <div className={`${cls}__kinds`}>
          <span className={`${cls}__label shrink-0`}>
            {t("credentials.kindLabel")}
          </span>
          {form.kindChoices.map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => form.setCredKind(k)}
              className={`${cls}__kind${form.credKind === k ? " is-on" : ""}`}
            >
              {t(k === "token" ? "credentials.kindOAuthToken" : KIND_BADGE[k].key)}
            </button>
          ))}
        </div>
      )}

      <label className={`${cls}__field`}>
        <span className={`${cls}__label`}>
          {t("credentials.label")}
          <span className={`${cls}__labelhint`}>
            {t("credentials.labelHint")}
          </span>
        </span>
        <input
          type="text"
          value={form.label}
          maxLength={32}
          autoFocus
          placeholder={t("credentials.labelPlaceholder")}
          onChange={(e) => form.setLabel(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") form.submit();
          }}
          className="input-box"
        />
        {/* 校验态提示（非提交后才报）：编辑态清空备注时提交按钮同步禁用 */}
        {!form.labelValid && (
          <span className={`${cls}__err`}>
            {t("credentials.labelRequired")}
          </span>
        )}
      </label>

      <label className={`${cls}__field`}>
        <span className={`${cls}__label`}>
          {t("credentials.secret")}
          <span className={`${cls}__labelhint`}>
            {/* 编辑时提示留空不变更；Cookie 型添加时给出「请求头 / cURL
                均可粘贴」的引导（后端会自动归一）。按当前生效类型判断：
                类型可选的表单切到 Cookie 时同样给出 */}
            {form.isEdit
              ? t("credentials.secretKeepHint")
              : form.activeKind === "cookie"
                ? t("credentials.secretHintCookie")
                : ""}
          </span>
        </span>
        <span className="relative block">
          <input
            type={form.showSecret ? "text" : "password"}
            value={form.secret}
            autoComplete="off"
            placeholder={form.isEdit ? t("credentials.secretKeepHint") : form.secretPlaceholder}
            onChange={(e) => form.setSecret(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") form.submit();
            }}
            className={`input-box ${cls}__secret`}
          />
          <button
            type="button"
            onClick={form.toggleShowSecret}
            title={form.showSecret ? t("credentials.secretHide") : t("credentials.secretShow")}
            className={`${cls}__eye`}
          >
            {form.showSecret ? <EyeOffGlyph /> : <EyeGlyph />}
          </button>
        </span>
        {!form.secretValid && (
          <span className={`${cls}__err`}>
            {t("credentials.secretRequired")}
          </span>
        )}
      </label>

      {/* region 下拉：仅提供选项的 provider 显示。改用共用 DropdownMenu
          （原生弹层暗色下选中项是系统灰底、文字对比不足），label 结构与
          提交校验保持原样；组件默认外观与旁边输入框同族，两窗通用。
          选项头部插入「默认」（value = ""，即未选区域的提交语义）：改版前
          初始值是空串、下拉显示一个空框，新样式下像坏了——显式给「默认」
          选项后未选状态有可读文案，提交语义不变 */}
      {regionOptions && regionOptions.length > 0 && (
        <label className={`${cls}__field`}>
          <span className={`${cls}__label`}>{t("credentials.region")}</span>
          <DropdownMenu
            ariaLabel={t("credentials.region")}
            options={[
              { value: "", label: t("credentials.regionNone") },
              ...regionOptions.map((opt) => ({
                value: opt.value,
                label: opt.label,
              })),
            ]}
            value={form.region}
            onChange={form.setRegion}
            className="w-full"
          />
        </label>
      )}

      {/* 失败错误：渲染在弹层内部（提交按钮上方），不被卡片遮罩盖住 */}
      {form.error && (
        <p className={`${cls}__err ${cls}__err--block`}>
          {form.error}
        </p>
      )}
    </>
  );
}

/** OAuth 设备码视图：user_code 醒目展示 + 打开授权页 + 阶段状态提示。
 *  授权成功后凭证已在后端落库（父组件通知即时完成），弹层自动关闭；
 *  拒绝/过期/失败给出中文提示并可重新发起。 */
function OAuthDeviceView({
  cls,
  btn,
  form,
}: {
  cls: string;
  btn: CredentialButtonVariants;
  form: CredentialFormState;
}) {
  const { t } = useI18n();
  const info = form.oauthInfo;
  const phase = form.oauthPhase;
  const regionLabel =
    form.oauthRegion === "global"
      ? t("credentials.regionGlobal")
      : form.oauthRegion === "cn"
        ? t("credentials.regionCn")
        : t("credentials.regionNone");
  return (
    <div>
      <p className={`${cls}__hint`}>
        {t("credentials.oauthStepHint")}
      </p>
      {/* 当前会话使用的区域（发起时表单所选）：国际站账号需与账号站点一致 */}
      <p className={`${cls}__hint ${cls}__hint--flush`}>
        {t("credentials.oauthRegionCurrent", { region: regionLabel })}
      </p>

      {/* user_code 醒目展示 + 复制（验证页要求输入时用）：等宽字体标识内容。
          断行只允许在连字符之后（每段保留结尾连字符、段后插 <wbr />，连字符
          后紧跟数字处浏览器默认不断，要显式给断点），特大字号下最多断成
          「XXXX-」/「1234」两行而不是连字符独占一行；无连字符的长码用
          --anywhere 修饰类保留任意断点兜底 */}
      <div className={`${cls}__code`}>
        <span
          className={`${cls}__codetext${
            (info?.userCode ?? "").includes("-") ? "" : ` ${cls}__codetext--anywhere`
          }`}
        >
          {(info?.userCode ?? "····").split("-").map((seg, i, segs) => (
            <span key={i}>
              {seg}
              {i < segs.length - 1 && "-"}
              {i < segs.length - 1 && <wbr />}
            </span>
          ))}
        </span>
        <button
          type="button"
          onClick={form.copyUserCode}
          disabled={!info}
          className={btn.mini}
          title={t("credentials.oauthCopy")}
        >
          {form.copyState === "copied"
            ? t("credentials.oauthCopied")
            : form.copyState === "failed"
              ? t("credentials.oauthCopyFail")
              : t("credentials.oauthCopy")}
        </button>
      </div>

      {/* 阶段状态：发起中 / 等待授权（含有效期）/ 成功 / 终态原因 */}
      {phase === "starting" && (
        <p className={`${cls}__hint ${cls}__hint--pulse`}>
          {t("credentials.oauthStarting")}
        </p>
      )}
      {phase === "waiting" && (
        <p className={`${cls}__hint ${cls}__hint--pulse ${cls}__hint--warn`}>
          {t("credentials.oauthWaiting")}
          {info && info.expiresIn > 0
            ? ` ${t("credentials.oauthValidFor", {
                minutes: Math.max(1, Math.round(info.expiresIn / 60)),
              })}`
            : ""}
        </p>
      )}
      {phase === "success" && (
        <p className={`${cls}__hint ${cls}__hint--ok`}>
          {t("credentials.oauthSuccess")}
        </p>
      )}
      {(phase === "denied" || phase === "expired" || phase === "error") && (
        <p
          className={`${cls}__err ${cls}__err--block${
            phase === "expired" ? ` ${cls}__err--warn` : ""
          }`}
        >
          {form.oauthMessage ??
            t(
              phase === "denied"
                ? "credentials.oauthDenied"
                : "credentials.oauthExpired"
            )}
        </p>
      )}

      {/* 操作区：成功态已无需操作（弹层即将自动关闭），隐藏避免误点 */}
      {phase !== "success" && (
        <div className={`${cls}__acts`}>
          <button
            type="button"
            onClick={form.backToForm}
            className={btn.secondary}
          >
            {t("credentials.oauthBack")}
          </button>
          {phase === "waiting" || phase === "starting" ? (
            <button
              type="button"
              onClick={form.openVerification}
              disabled={!info}
              className={btn.primary}
            >
              {t("credentials.oauthOpen")}
            </button>
          ) : (
            <button
              type="button"
              onClick={form.startOauth}
              className={btn.primary}
            >
              {t("credentials.oauthRetry")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** secret 显隐切换：睁眼（当前明文，点击隐藏） */
function EyeGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="h-3 w-3"
      aria-hidden
    >
      <path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12Z" />
      <circle cx="12" cy="12" r="2.5" />
    </svg>
  );
}

/** secret 显隐切换：闭眼（当前掩码，点击显示） */
function EyeOffGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="h-3 w-3"
      aria-hidden
    >
      <path d="M10.6 5.9A10.9 10.9 0 0 1 12 5.5c6.5 0 10 6.5 10 6.5a17.6 17.6 0 0 1-2.4 3.2M6.1 6.9A16.9 16.9 0 0 0 2 12s3.5 6.5 10 6.5a10 10 0 0 0 4-.8" />
      <path d="m3 3 18 18" />
      <path d="M9.9 9.9a2.5 2.5 0 0 0 3.5 3.5" />
    </svg>
  );
}
