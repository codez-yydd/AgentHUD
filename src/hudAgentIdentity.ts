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

export type HudAgentRowIssue = "missing" | "duplicate" | null;

export interface HudAgentRowKey {
  key: string;
  issue: HudAgentRowIssue;
}

/** 排序页行 key：正常账号按稳定 ID；缺失或重复 ID 的异常行用带序号的
 *  无碰撞临时 key，避免 React 复用旧节点留下幽灵行。 */
export function hudAgentRowKeys(
  agents: readonly HudAgentIdentity[]
): HudAgentRowKey[] {
  const ids = agents.map(hudAgentId);
  const counts = new Map<string, number>();
  for (const id of ids) {
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return ids.map((id, index) => {
    if (!id) {
      return {
        key: JSON.stringify(["hud-agent", "missing", index]),
        issue: "missing",
      };
    }
    if ((counts.get(id) ?? 0) > 1) {
      return {
        key: JSON.stringify(["hud-agent", "duplicate", index]),
        issue: "duplicate",
      };
    }
    return {
      key: JSON.stringify(["hud-agent", "id", id]),
      issue: null,
    };
  });
}

const LEGACY_SOURCE_ORDER = new Set(["minimax", "opencodego"]);
const HUD_AGENT_ORDER_LIMIT = 64;

/** 给每个可见账号算出命中的排序位置：精确 id 优先；旧裸 minimax/opencodego
 *  最多匹配一个未被显式排位的同来源账号。显示排序与设置页移动共用此规则。 */
function hudAgentOrderRanks<T extends HudAgentIdentity>(
  agents: readonly T[],
  order: readonly string[] | null | undefined
): Array<number | null> {
  if (!order?.length || !agents.length) return agents.map(() => null);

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

  return agents.map((agent, index) => {
    const id = hudAgentId(agent);
    return (id ? exact.get(id) : undefined) ?? bare.get(index) ?? null;
  });
}

/** 兼容旧排序配置：精确 id 优先；旧裸 minimax/opencodego 只给该来源
 *  首个未被显式 id 排位的条目一次；其余按数据顺序稳定排后。 */
export function orderHudAgents<T extends HudAgentIdentity>(
  agents: readonly T[],
  order: readonly string[] | null | undefined
): T[] {
  if (!order?.length || !agents.length) return [...agents];
  const ranks = hudAgentOrderRanks(agents, order);

  return agents
    .map((agent, index) => {
      return {
        agent,
        index,
        rank: ranks[index] ?? Number.MAX_SAFE_INTEGER,
      };
    })
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ agent }) => agent);
}

export interface NormalizedHudAgentOrder {
  items: string[];
  /** 原始顺序里存在超过 64 个不同的非空项。 */
  overflow: boolean;
}

/** 与 Rust 侧 agent_order 的 trim / 去空 / 去重 / 最多 64 项对齐。 */
export function normalizeHudAgentOrder(
  order: readonly string[] | null | undefined
): NormalizedHudAgentOrder {
  const seen = new Set<string>();
  const items: string[] = [];
  let overflow = false;
  for (const rawKey of order ?? []) {
    const key = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (items.length >= HUD_AGENT_ORDER_LIMIT) {
      overflow = true;
      continue;
    }
    items.push(key);
  }
  return { items, overflow };
}

export type HudAgentOrderMoveResult =
  | { ok: true; order: string[] }
  | { ok: false; reason: string };

/** 在页面当前显示的可见账号之间交换相邻两项的排序位置。index 是页面
 *  当前的显示次序，agents 可传原始或已排序数组。未匹配的旧项（含暂缺
 *  账号、暂未匹配的旧裸来源、未知 id）保留原位；已匹配项写精确 id；
 *  新出现账号按当前显示顺序追加。超过 64 项时只允许省掉末尾不影响显示
 *  顺序的新账号。 */
export function moveHudAgentInOrder<T extends HudAgentIdentity>(
  agents: readonly T[],
  order: readonly string[] | null | undefined,
  index: number,
  delta: number
): HudAgentOrderMoveResult {
  const to = index + delta;
  if (
    !Number.isInteger(index) ||
    !Number.isInteger(delta) ||
    Math.abs(delta) !== 1 ||
    index < 0 ||
    index >= agents.length ||
    to < 0 ||
    to >= agents.length
  ) {
    return {
      ok: false,
      reason: delta < 0 ? "已经到最上面，无法继续上移。" : "已经到最下面，无法继续下移。",
    };
  }

  const normalized = normalizeHudAgentOrder(order);
  if (normalized.overflow) {
    return {
      ok: false,
      reason: "排序最多 64 项，当前已超出，请点「恢复默认顺序」后再调整。",
    };
  }

  const visible = orderHudAgents(agents, normalized.items);
  const ids = visible.map(hudAgentId);
  if (ids.some((id) => !id)) {
    return {
      ok: false,
      reason:
        "有账号的信息不完整，暂时无法分辨，所以不能调整顺序。请稍后重试，或重新打开设置窗口后再试。",
    };
  }
  if (new Set(ids).size !== ids.length) {
    return {
      ok: false,
      reason:
        "有两个账号的信息重复，暂时无法分辨，所以不能调整顺序。请稍后重试，或重新打开设置窗口后再试。",
    };
  }

  const ranks = hudAgentOrderRanks(visible, normalized.items);
  const matched = new Set<number>();
  const slotAgent = new Map<number, number>();
  for (let i = 0; i < ranks.length; i++) {
    const rank = ranks[i];
    if (rank == null) continue;
    if (slotAgent.has(rank)) {
      return {
        ok: false,
        reason: "无法确定这些账号该排在哪个位置，所以没有保存。请稍后重试。",
      };
    }
    slotAgent.set(rank, i);
    matched.add(i);
  }

  interface MoveEntry {
    value: string;
    isNew: boolean;
  }
  const entries: MoveEntry[] = [];
  const entryOfAgent: number[] = visible.map(() => -1);
  for (let i = 0; i < normalized.items.length; i++) {
    const agentIndex = slotAgent.get(i);
    if (agentIndex == null) {
      entries.push({ value: normalized.items[i], isNew: false });
    } else {
      entryOfAgent[agentIndex] = entries.length;
      entries.push({ value: ids[agentIndex], isNew: false });
    }
  }
  for (let i = 0; i < visible.length; i++) {
    if (matched.has(i)) continue;
    entryOfAgent[i] = entries.length;
    entries.push({ value: ids[i], isNew: true });
  }
  if (entryOfAgent.some((entry) => entry < 0)) {
    return {
      ok: false,
      reason: "无法确定这些账号该排在哪个位置，所以没有保存。请稍后重试。",
    };
  }

  const moved = entryOfAgent[index];
  const target = entryOfAgent[to];
  [entries[moved], entries[target]] = [entries[target], entries[moved]];

  const desired = [...visible];
  [desired[index], desired[to]] = [desired[to], desired[index]];
  const replayMatches = (items: readonly string[]) => {
    const replay = orderHudAgents(visible, items);
    return (
      replay.length === desired.length &&
      replay.every((agent, replayIndex) => agent === desired[replayIndex])
    );
  };

  let trimmed = false;
  if (entries.length > HUD_AGENT_ORDER_LIMIT) {
    const overflow = entries.slice(HUD_AGENT_ORDER_LIMIT);
    if (overflow.some((entry) => !entry.isNew)) {
      return {
        ok: false,
        reason: "排序最多 64 项，这次移动无法保存，请点「恢复默认顺序」后再调整。",
      };
    }
    entries.length = HUD_AGENT_ORDER_LIMIT;
    trimmed = true;
  }

  if (!replayMatches(entries.map((entry) => entry.value))) {
    return {
      ok: false,
      reason: trimmed
        ? "排序最多 64 项，省掉末尾新账号会改变顺序，请点「恢复默认顺序」后再调整。"
        : "这次移动无法保存成正确的顺序，请稍后重试。",
    };
  }
  return { ok: true, order: entries.map((entry) => entry.value) };
}
