/** HUD 条目身份：新数据带稳定 id（source:credential_id）；只有老单条数据
 *  没有 id 时才回退到 source。多条同源且都没有 id 时绝不猜第一条。 */
export interface HudAgentIdentity {
  id?: unknown;
  source: string;
  account?: string;
}

/** 外部 id 必须先是字符串才能 trim；非字符串按老数据无 id 处理。 */
function hudAgentId(agent: HudAgentIdentity): string {
  return typeof agent.id === "string" ? agent.id.trim() : "";
}

export function hudAgentKey(agent: HudAgentIdentity): string {
  const id = hudAgentId(agent);
  return id || agent.source;
}

/** 按 id（以及可选的 source）精确找条目；缺失 id 时只接受该 source
 *  唯一的一条。返回 null 表示不能安全选择。 */
export function findHudAgent<T extends HudAgentIdentity>(
  agents: readonly T[] | null | undefined,
  id: unknown,
  source?: string | null
): T | null {
  const wanted = typeof id === "string" ? id.trim() : "";
  if (!agents) return null;
  if (wanted) {
    const matches = agents.filter(
      (agent) =>
        hudAgentKey(agent) === wanted &&
        (!source || agent.source === source)
    );
    return matches.length === 1 ? matches[0] : null;
  }
  // 老单条事件可以不带 id；非字符串/带空白的无效 id 不能借此回退到
  // 同服务条目，否则会把“查找甲”静默变成“打开乙”。
  if (id !== undefined && id !== null && id !== "") return null;
  if (!source) return null;
  const matches = agents.filter((agent) => agent.source === source);
  return matches.length === 1 ? matches[0] : null;
}

/** 同一服务是否有多个可见账号（用于 Token 区标“服务汇总”）。 */
export function hasMultipleHudAccounts(
  agents: readonly HudAgentIdentity[] | null | undefined,
  source: string
): boolean {
  return (agents ?? []).filter((agent) => agent.source === source).length > 1;
}

const LEGACY_SOURCE_ORDER = new Set(["minimax", "opencodego"]);

/** 兼容旧排序配置：精确 id 优先；旧裸 minimax/opencodego 只给该来源
 *  首个未被显式 id 排位的条目一次；其余按数据顺序稳定排后。 */
export function orderHudAgents<T extends HudAgentIdentity>(
  agents: readonly T[],
  order: readonly string[] | null | undefined
): T[] {
  if (!order?.length || !agents.length) return [...agents];

  const exact = new Map<string, number>();
  for (let i = 0; i < order.length; i++) {
    const rawKey = order[i];
    const key = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!key || exact.has(key)) continue;
    if (agents.some((agent) => hudAgentId(agent) === key)) {
      exact.set(key, i);
    }
  }

  const bare = new Map<number, number>();
  const bareSeen = new Set<string>();
  for (let i = 0; i < order.length; i++) {
    const rawKey = order[i];
    const key = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!key || exact.has(key) || !LEGACY_SOURCE_ORDER.has(key) || bareSeen.has(key)) {
      continue;
    }
    bareSeen.add(key);
    const index = agents.findIndex(
      (agent, index) =>
        agent.source === key &&
        !exact.has(hudAgentId(agent)) &&
        !bare.has(index)
    );
    if (index >= 0) bare.set(index, i);
  }

  return agents
    .map((agent, index) => {
      const id = hudAgentId(agent);
      return {
        agent,
        index,
        rank: (id ? exact.get(id) : undefined) ?? bare.get(index) ?? Number.MAX_SAFE_INTEGER,
      };
    })
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ agent }) => agent);
}
