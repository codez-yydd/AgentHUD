/**
 * 添加服务浮层：StatsPanel tab 栏「＋」按钮的下拉服务选择卡。
 *
 * 解决「新服务的 tab 默认隐藏（有凭证才显示）→ 新用户没有添加第一个
 * 凭证的入口」的死循环：浮层列出全部凭证型服务，点选后由 StatsPanel 弹出
 * 该服务的添加凭证表单（复用 CredentialsCard 的 CredentialFormDialog），
 * 添加成功后 tab 自动出现并切换。
 *
 * 排除项两类：纯本地型（gemini：数据只来自本地 CLI 登录态，凭证不参与查询，
 * 列出来也无凭证可录）与产品上不提供录入入口的 moonshot（见
 * agentVisibility.NO_CREDENTIAL_ENTRY_AGENTS）。双数据源 provider
 * （opencodego / minimax：本地库或官方 API Key 任一可用）必须保留——没装
 * 对应 CLI、把订阅用在别的 agent 的用户正是靠这里录入第一条 Key。
 *
 * 本组件为纯展示浮层：外点关闭与 Esc 关闭由 StatsPanel 的锚容器负责
 * （「＋」按钮需包含在点击豁免范围内，保证再次点击按钮可正常切换开关）。
 */
import type { MessageKey } from "./i18n";
import { useI18n } from "./i18n";
import { useDataCache } from "./DataCache";
import {
  AGENT_COLOR,
  AGENT_VISIBILITY_OPTIONS,
  CREDENTIAL_AGENTS,
  CREDENTIAL_AGENT_KIND,
  canAddCredential,
  type CredentialAgentId,
} from "./agentVisibility";
import { KIND_BADGE } from "./CredentialsCard";
import { NOT_YET_PROVIDERS } from "./GenericQuotaPanel";
import { BrandTile } from "./BrandTile";

/** 可添加凭证的服务清单：凭证型 provider 去掉两类——「无凭证可录」的纯本地型
 *  （gemini）与「产品上不提供录入入口」的 provider（现仅 moonshot，见
 *  NO_CREDENTIAL_ENTRY_AGENTS），统一由静态判定 canAddCredential 收口。
 *  opencodego / minimax 属于**双数据源**：没装 CLI 只想用 API Key 的用户正是
 *  靠本浮层录第一条 Key（录完对应 tab 自动出现），故必须留在清单里。
 *  注意不能用 localOnlyMode 当过滤器：它是运行时状态（受「当前是否已配凭证」
 *  影响），会把仍需要入口的 provider 在未配 Key 时错误排除，而「没配 Key」
 *  恰恰是最需要入口的场景。 */
const ADDABLE_SERVICES: readonly CredentialAgentId[] = CREDENTIAL_AGENTS.filter(
  (id) => canAddCredential(id)
);

interface AddServiceMenuProps {
  /** 点选某个服务（StatsPanel 关闭浮层并弹出该服务的添加表单） */
  onPick: (provider: CredentialAgentId) => void;
}

/** 服务选择下拉卡：每行 = 品牌图标 + 品牌名 + 凭证类型徽章 + 已有凭证数 +
 *  简短说明；未接入查询的服务（doubao）加「查询即将上线」标记。列表超一屏
 *  可滚动；已有凭证的服务同样可点（支持继续添加多账号）。 */
export function AddServiceMenu({ onPick }: AddServiceMenuProps) {
  const { t } = useI18n();
  // 已有凭证数（掩码元数据缓存；未加载的 provider 不显示计数，不在此处
  // 主动拉取——避免浮层打开时对 11 个 provider 并发读文件）
  const { credentials } = useDataCache();

  return (
    <div
      className="p-addmenu"
      role="menu"
      aria-label={t("credentials.addServiceTitle")}
    >
      <div className="p-addmenu__head">
        <div className="p-addmenu__title">
          {t("credentials.addServiceTitle")}
        </div>
        <p className="p-addmenu__hint">{t("credentials.addServiceHint")}</p>
      </div>
      <div className="p-addmenu__list">
        {ADDABLE_SERVICES.map((id) => {
          const label =
            AGENT_VISIBILITY_OPTIONS.find((o) => o.id === id)?.label ?? id;
          const kindBadge = KIND_BADGE[CREDENTIAL_AGENT_KIND[id]];
          const count = credentials[id]?.length ?? 0;
          return (
            <button
              key={id}
              type="button"
              role="menuitem"
              onClick={() => onPick(id)}
              className="p-addmenu__item"
            >
              <BrandTile
                brand={id}
                color={AGENT_COLOR[id]}
                size={20}
                className="p-addmenu__tile"
              />
              <span className="p-addmenu__body">
                <span className="p-addmenu__nameline">
                  <span className="p-addmenu__name">{label}</span>
                  <span className="p-chip">{t(kindBadge.key)}</span>
                  {count > 0 && (
                    <span className="p-chip" title={t("credentials.entriesCount", { n: count })}>
                      {t("credentials.entriesCount", { n: count })}
                    </span>
                  )}
                  {NOT_YET_PROVIDERS.includes(id) && (
                    <span className="p-chip">
                      {t("credentials.comingSoon")}
                    </span>
                  )}
                </span>
                <span className="p-addmenu__desc">
                  {t(`credentials.guideBrief.${id}` as MessageKey)}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
