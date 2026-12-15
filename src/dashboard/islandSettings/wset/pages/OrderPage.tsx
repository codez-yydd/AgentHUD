/**
 * 页②「排序」：账号在收起胶囊额度环 / 主页额度卡里的先后顺序。
 */
import { agentLabel, BrandMark } from "../../../../island/ui";
import { islandOpencodeGoBadge } from "../../../../island/opencodeGoBadge";
import { hudAgentRowKeys, moveHudAgentInOrder } from "../../../../hudAgentIdentity";
import { useOrderedAgents } from "../../useAgentUsage";
import { Button, IconButton, Note, PageHeader, Row, Section } from "../controls";
import { ArrowDownIcon, ArrowUpIcon } from "../icons";
import type { PageProps } from "./common";
import { UnsupportedTag } from "./common";

/** 排序表所在点路径 */
const ORDER_KEY = "agenthud.agent_order";

export function OrderPage({ draft }: PageProps) {
  const orderValue = draft.value(ORDER_KEY);
  const order = Array.isArray(orderValue)
    ? orderValue.filter((item): item is string => typeof item === "string")
    : [];
  const { agents, now } = useOrderedAgents(order);
  const hasCustomOrder = order.length > 0;
  const rowKeys = hudAgentRowKeys(agents);
  const hasRowIssue = rowKeys.some((row) => row.issue !== null);

  /** 上移 / 下移一位：只交换相邻两个可见账号的排序位置，保留暂缺/未匹配项 */
  const move = (index: number, delta: number) => {
    if (hasRowIssue) return;
    const result = moveHudAgentInOrder(agents, order, index, delta);
    if (!result.ok) {
      draft.setStatus(result.reason, "danger", true);
      return;
    }
    draft.setValue(ORDER_KEY, result.order);
  };

  return (
    <>
      <PageHeader
        title="排序"
        desc="收起胶囊里的同心额度环和主页额度卡按这里的顺序排列；新出现的账号排到最后。"
      />

      <Section title="账号顺序">
        <Row
          wide
          title="账号顺序"
          desc="用 ↑↓ 调整先后；改动后会自动保存，并同步到灵动岛的收起态与主页。"
          tag={<UnsupportedTag draft={draft} keyName={ORDER_KEY} />}
          rowKey={ORDER_KEY}
        >
          {agents.length === 0 ? (
            <p className="wset-empty">
              还没读到账号数据 —— 灵动岛启动并拿到首帧额度快照后，这里会自动出现。
            </p>
          ) : (
            <div className="wset-agents">
              {agents.map((agent, index) => {
                const rowKey = rowKeys[index];
                const badge = islandOpencodeGoBadge(agent, now);
                const brand = agentLabel(agent.source);
                const issueText = rowKey.issue === "missing"
                  ? "账号信息不完整，暂时不能移动，请等待刷新"
                  : rowKey.issue === "duplicate"
                  ? "账号信息有重复，暂时不能移动，请等待刷新"
                  : "";
                const subtitle = [badge.accountText, agent.plan?.trim(), issueText]
                  .filter((part): part is string => Boolean(part))
                  .join(" · ");
                const rowTitle = [
                  brand,
                  badge.sourceLabel ? `来源：${badge.sourceLabel}` : "",
                  badge.accountText,
                  agent.plan?.trim(),
                  badge.localRisk,
                  issueText,
                ].filter((part): part is string => Boolean(part)).join(" · ");
                return (
                  <div className="wset-agent" key={rowKey.key}>
                    <span className="wset-agent__icon">
                      <BrandMark source={agent.source} size={18} />
                    </span>
                    <span className="wset-agent__text" title={rowTitle}>
                      <span className="wset-agent__title">
                        <b title={rowTitle}>{brand}</b>
                        {badge.sourceLabel ? (
                          <span
                            className="wset-agent__source"
                            data-origin={badge.origin ?? undefined}
                            title={rowTitle}
                            aria-label={badge.localRisk
                              ? `${badge.sourceLabel}：${badge.localRisk}`
                              : badge.sourceLabel}
                          >
                            {badge.sourceLabel}
                          </span>
                        ) : null}
                      </span>
                      {subtitle ? (
                        <span className="wset-agent__sub" title={rowTitle}>
                          {subtitle}
                        </span>
                      ) : null}
                    </span>
                    <span className="wset-agent__ops">
                      <IconButton
                        size={24}
                        ariaLabel={`第 ${index + 1} 项，${rowTitle} 上移`}
                        title={`第 ${index + 1} 项，${rowTitle} 上移`}
                        disabled={hasRowIssue || index === 0}
                        onClick={() => move(index, -1)}
                      >
                        <ArrowUpIcon size={12} />
                      </IconButton>
                      <IconButton
                        size={24}
                        ariaLabel={`第 ${index + 1} 项，${rowTitle} 下移`}
                        title={`第 ${index + 1} 项，${rowTitle} 下移`}
                        disabled={hasRowIssue || index === agents.length - 1}
                        onClick={() => move(index, 1)}
                      >
                        <ArrowDownIcon size={12} />
                      </IconButton>
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          <div className="wset-inline-foot">
            <Button
              size="sm"
              disabled={!hasCustomOrder || agents.length === 0}
              onClick={() => draft.setValue(ORDER_KEY, [])}
            >
              恢复默认顺序
            </Button>
          </div>
          <Note>
            顺序保存在 settings.json 的 agenthud.agent_order 里，应用重启后仍然有效；
            「恢复默认顺序」只是清空自定义顺序，不会删除任何账号。
          </Note>
        </Row>
      </Section>
    </>
  );
}
