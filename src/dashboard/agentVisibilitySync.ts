/**
 * 主窗口的 Agent 展示可见性联动（自悬浮窗 App.tsx 迁移，主窗口成为配置
 * 宿主后的唯一「设置入口写入方」）：
 *
 *  1) presence 探测：挂载批量查探测名单（凭证型 provider + claude/cursor
 *     「其他账号」+ dsh/deepseek 特判）；凭证增删改后单点重查——事件源为
 *     同窗 window 事件与跨窗 Tauri 事件（zbar://credentials-changed）双路：
 *     凭证操作 UI 全在悬浮窗（CredentialsCard / 添加服务表单），跨窗事件
 *     让本 hook 在主窗口在场时接住联动（= 升级前悬浮窗内联动的等价行为）；
 *     主窗聚焦/恢复可见时仅对尚未发现的 Grok、DeepSeek、MiniMax Code、
 *     OpenCode 补一次本地检查（合并连续的 visibilitychange/focus，识别
 *     外部终端新出现的来源；minimax/opencodego 的 presence 也可能只来自
 *     本机用量，不代表已验证订阅；不轮询，已有账号的周期切换与退出仍由
 *     useLoginChange 和本地历史负责）；
 *  2) 「有凭证自动显示」：presence 由无到有的瞬间 enableAgentByCredential
 *     （幂等；显式关闭过的 agent 不再自动开启）；
 *  3) visibility 变化监听：同窗 window 事件 + 跨窗 zbar://agent-visibility-
 *     changed（含本 hook 的设置写入与其他窗口的联动写入）→ 重读 localStorage
 *     刷新 state，并镜像到 Rust（ZCode 注入额度线程读取的名单）；
 *  4) 「远端有数据也显示」：每 5 分钟查同步服务的 source 清单，有数据即
 *     自动开启对应 agent（Kimi / DSH / OpenCode / MiniMax Code 四个本地
 *     采集型来源，解决「别的设备在用、本机没装 CLI 时远端数据无入口」）；
 *  5) 设置页写路径 setAgentVisible：显式关闭标记（manually-disabled）+
 *     localStorage 保存 + Rust 镜像 + 跨窗广播（悬浮窗收事件重读 tab 显隐）。
 *
 * 悬浮窗 App.tsx 侧保留：presence 探测（喂 DataProvider 轮询门槛与 tab
 * 门槛）、「有凭证自动显示」（凭证添加宿主在本窗，保证主窗口不在场时
 * CredentialsCard 路径的闭环）与启动/变更镜像（主窗口关闭即销毁，本窗
 * 常驻时兜底刷新 Rust 名单）。两侧写入均经 broadcastAgentVisibilityChanged
 * 互相同步，enable/disable 与镜像幂等，双窗并发无竞态伤害。
 */
import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  AGENT_VISIBILITY_BROADCAST_EVENT,
  AGENT_VISIBILITY_EVENT,
  bridgeCredentialChanges,
  CREDENTIALS_CHANGED_EVENT,
  CREDENTIAL_AGENT_ALIAS,
  CREDENTIAL_AGENTS,
  PRESENCE_PROVIDERS,
  RESUME_PRESENCE_PROVIDERS,
  REMOTE_SOURCE_AGENTS,
  broadcastAgentVisibilityChanged,
  clearAgentManuallyDisabled,
  enableAgentByCredential,
  loadAgentVisibility,
  markAgentManuallyDisabled,
  saveAgentVisibility,
  type AgentId,
  type AgentVisibility,
} from "../agentVisibility";
import {
  dashboardPresence,
  hasDshPlatformGrant,
  hasProviderCredentials,
  remoteSourcePresence,
  syncAgentVisibility,
} from "../api";

const targets = new Map<string, AgentId>([
  ["copilot", "copilot"],
  ...CREDENTIAL_AGENTS.map(id => [id, id] as const),
  ...CREDENTIAL_AGENT_ALIAS.map(({ provider, agent }) => [provider, agent] as const),
]);

export function useAgentVisibilitySync(): {
  agentVisibility: AgentVisibility;
  setAgentVisible: (id: AgentId, visible: boolean) => void;
} {
  const [agentVisibility, setAgentVisibility] = useState<AgentVisibility>(() =>
    loadAgentVisibility()
  );

  // 设置页开关写路径（主窗口是唯一设置入口；写 localStorage + Rust 镜像 +
  // 跨窗广播，悬浮窗监听后重读刷新 tab 显隐）。显式关闭标记：手动关闭的
  // 凭证型 agent 此后 presence 无→有不再被「有凭证自动显示」打开，重新
  // 手动开启即清除标记恢复联动。
  const setAgentVisible = (id: AgentId, visible: boolean) => {
    if (visible) {
      clearAgentManuallyDisabled(id);
    } else {
      markAgentManuallyDisabled(id);
    }
    setAgentVisibility((current) => {
      const next = { ...current, [id]: visible };
      saveAgentVisibility(next);
      // 同步 Rust 侧镜像：ZCode 注入额度线程据此只查/只显示开启的 agent
      void syncAgentVisibility(next).catch(() => {});
      broadcastAgentVisibilityChanged();
      return next;
    });
  };

  // 挂载时把 localStorage 里的展示开关镜像到 Rust（注入额度线程/后续冷启
  // 动读取），避免首次运行还按默认名单显示
  useEffect(() => {
    void syncAgentVisibility(loadAgentVisibility()).catch(() => {});
  }, []);

  // 1) presence 探测：启动批量查全部探测名单；凭证增删改事件后重查该
  //    provider（同窗事件源：未来主窗口内的凭证操作；跨窗事件源：悬浮窗
  //    的 CredentialsCard / 添加服务表单，见 notifyCredentialsChanged）
  useEffect(() => {
    let alive = true;
    // 启动、恢复和凭证变更可能并发；按 provider 独立防旧结果覆盖新状态。
    const probeSeq = new Map<string, number>();
    let resumeTimer: number | undefined;
    // Presence itself is not rendered. Only real visibility changes update React.
    const present = new Set<string>();
    const inflight = new Set<string>();
    const probe = (providers: readonly string[], startup = false) => {
      if (!providers.length) return;
      const requests = providers.map(provider => {
        const seq = (probeSeq.get(provider) ?? 0) + 1;
        probeSeq.set(provider, seq);
        inflight.add(provider);
        return { provider, seq };
      });
      const apply = (provider: string, seq: number, has?: boolean) => {
        if (!alive || probeSeq.get(provider) !== seq) return;
        inflight.delete(provider);
        if (typeof has !== "boolean") return;
        if (!has) {
          present.delete(provider);
        } else if (!present.has(provider)) {
          present.add(provider);
          const agent = targets.get(provider);
          if (agent) enableAgentByCredential(agent);
        }
      };
      const single = () => {
        for (const { provider, seq } of requests) {
          if (!alive || probeSeq.get(provider) !== seq) continue;
          const result = provider === "deepseek"
            ? Promise.all([
                hasProviderCredentials(provider).catch(() => false),
                hasDshPlatformGrant().catch(() => false),
              ]).then(([key, grant]) => key || grant)
            : hasProviderCredentials(provider);
          result.then(has => apply(provider, seq, has), () => apply(provider, seq));
        }
      };
      if (!startup) return single();
      dashboardPresence(providers).then(values => {
        for (const { provider, seq } of requests) apply(provider, seq, values[provider]);
      }).catch(single);
    };
    // Register change listeners before scheduling non-blocking startup work.
    const initial = window.setTimeout(() => {
      if (alive) probe(PRESENCE_PROVIDERS.filter(p => !probeSeq.has(p)), true);
    }, 0);
    const onCredentialsChanged = (provider: unknown) => {
      if (
        typeof provider === "string" &&
        provider &&
        PRESENCE_PROVIDERS.includes(provider)
      ) {
        probe([provider]);
      }
    };
    const onWindowEvent = (e: Event) => {
      onCredentialsChanged((e as CustomEvent<{ provider: string }>).detail?.provider);
    };
    // 恢复可见时系统常先发 visibilitychange 再发 focus，用一个短定时器
    // 合并这对连续事件；仅补查尚未发现的 Grok/DeepSeek/minimax/opencodego，
    // 已有账号的登录周期切换与退出仍由 useLoginChange 和本地历史负责。
    // 卸载或已切回隐藏窗口时丢弃待执行的检查。
    const scheduleResumeCheck = () => {
      if (resumeTimer !== undefined) return;
      resumeTimer = window.setTimeout(() => {
        resumeTimer = undefined;
        if (!alive || document.visibilityState !== "visible") return;
        const missing = RESUME_PRESENCE_PROVIDERS.filter(
          (provider) => !present.has(provider) && !inflight.has(provider)
        );
        if (missing.length > 0) probe(missing);
      }, 50);
    };
    const onResume = () => {
      if (document.visibilityState === "visible") scheduleResumeCheck();
    };
    window.addEventListener(CREDENTIALS_CHANGED_EVENT, onWindowEvent);
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("focus", onResume);
    const stopBridge = bridgeCredentialChanges();
    return () => {
      alive = false;
      window.clearTimeout(initial);
      if (resumeTimer !== undefined) window.clearTimeout(resumeTimer);
      stopBridge();
      window.removeEventListener(CREDENTIALS_CHANGED_EVENT, onWindowEvent);
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("focus", onResume);
    };
  }, []);

  // 3) visibility 层监听：本 hook 之外的写入（两窗联动 enableAgentByCredential
  //    都带同窗 + 跨窗双广播）经事件通知重读 localStorage，保持单一真相源，
  //    并幂等刷新 Rust 镜像。
  useEffect(() => {
    const sync = () => {
      const next = loadAgentVisibility();
      setAgentVisibility(next);
      void syncAgentVisibility(next).catch(() => {});
    };
    window.addEventListener(AGENT_VISIBILITY_EVENT, sync);
    let dispose: (() => void) | undefined;
    let cancelled = false;
    listen(AGENT_VISIBILITY_BROADCAST_EVENT, sync)
      .then((unlisten) => {
        if (cancelled) unlisten();
        else dispose = unlisten;
      })
      .catch(() => {
        /* 静默：另一窗写入后延迟到下次挂载重读 */
      });
    return () => {
      cancelled = true;
      dispose?.();
      window.removeEventListener(AGENT_VISIBILITY_EVENT, sync);
    };
  }, []);

  // 4) 「远端有数据也显示」：后端读同步服务的模型清单并去重出 source，
  //    有数据即自动开启对应 tab（未启用同步 / 服务器不可达时返回空列表，
  //    行为与升级前一致）。用户显式关闭过的 agent 不会被重新打开
  //    （enableAgentByCredential 内部检查手动关闭标记）。每 5 分钟复查一次。
  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    let pending = false;
    let next = 0;
    const interval = 5 * 60_000;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!alive || pending || document.hidden) return;
      const delay = next - Date.now();
      if (delay > 0 && delay <= interval) {
        timer = window.setTimeout(schedule, delay);
        return;
      }
      pending = true;
      next = Date.now() + interval;
      remoteSourcePresence()
        .then((sources) => {
          if (!alive) return;
          const remote = new Set(sources);
          for (const { source, agent } of REMOTE_SOURCE_AGENTS) {
            if (remote.has(source)) enableAgentByCredential(agent);
          }
        })
        .catch(() => {
          // 探测失败视为无远端数据（不显示新 tab），不阻断启动
        })
        .finally(() => {
          pending = false;
          schedule();
        });
    };
    document.addEventListener("visibilitychange", schedule);
    schedule();
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", schedule);
      window.clearTimeout(timer);
    };
  }, []);

  return { agentVisibility, setAgentVisible };
}
