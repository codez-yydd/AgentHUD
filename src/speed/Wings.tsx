import { memo, useRef } from "react";
import { formatMoney, formatSeconds, formatTokens, formatTpsCompact, modelDisplayName } from "./format";
import { resolveVendor } from "./vendors";
import type { PoseBand, SpeedHudSnapshot } from "./types";
import { Sparkles, SpeedDigits } from "./SpeedEffects";
import { subscriptions, SubscriptionList } from "./Subscriptions";
import { DeviceRates, deviceSummary } from "./DeviceRates";
import "./wings.css";

interface Props {
  snapshot: SpeedHudSnapshot | null;
  reduced: boolean;
  band: PoseBand;
  locale: "zh" | "en";
  fallback: string;
  history: number[];
}

const moods = {
  idle: ["休息", "Rest"], cruise: ["轻快", "Cruise"], boost: ["元气", "Boost"],
  overdrive: ["全力", "Surge"], redline: ["化神", "Max"],
};

const Orbit = memo(function Orbit({ history }: Pick<Props, "history">) {
  const peak = Math.max(1, ...history);
  return <svg className="wing-orbit" viewBox="0 0 280 38" aria-hidden="true">
    <ellipse cx="140" cy="16" rx="132" ry="16" fill="none" stroke="currentColor" opacity=".16" />
    {Array.from({length:48}, (_, i) => {
      const v = history[i] ?? 0;
      const a = (i + 1) / 49 * Math.PI;
      const x = 140 - Math.cos(a) * 132;
      const y = 16 + Math.sin(a) * 16;
      return <path key={i} stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"
        d={`M${x} ${y}v-${1 + 9 * v / peak}`} opacity={i < history.length ? .55 + .45 * v / peak : .2} />;
    })}
  </svg>;
});

export function Wings({ snapshot: s, reduced, band, locale, fallback, history }: Props) {
  const zh = locale === "zh";
  const today = s?.today;
  const active = !!s?.models.length;
  const previous = useRef("");
  const model = s?.models[0];
  if (model) previous.current = modelDisplayName(model.modelId);
  const first = s?.performance.ttftAvgMs;
  return <div className="wings" aria-live="off">
    <Sparkles speed={s?.totalTps ?? 0} reduced={reduced} />
    <div className="wing-title"><i/>{previous.current || fallback}</div>
    <div className="wing-speed">
      <SpeedDigits target={s?.totalTps ?? 0} estimated={!!s?.estimated} reduced={reduced} />
      <span>tok/s</span><b>{moods[band][zh ? 0 : 1]}</b>
    </div>
    {s && (active || s.activeSessions > 0 || s.activeStreams > 0) && <div className="wing wing-perf">
      {active && <div>{zh ? "峰值" : "Top"} <b>{formatTpsCompact(s.performance.peakModelTps ?? 0)}</b><small> tok/s</small></div>}
      {first != null && <div>{zh ? "首字" : "TTFT"} <b className="wing-first">{formatSeconds(first)}</b></div>}
      <div>{zh ? "并发" : "Streams"} <b>{s.activeStreams}</b></div>
    </div>}
    {s && (today || s.outputUsdPerSec != null) && <div className="wing wing-cost">
      {s.outputUsdPerSec != null && <div>{zh ? "输出" : "Output"} <b>≈{formatMoney(s.outputUsdPerSec,"USD")}</b>/s</div>}
      {today && <div>{zh ? "今日费用" : "Cost"} <b>{formatMoney(today.cost, today.currency)}</b></div>}
    </div>}
    {active && <div className="wing wing-models" aria-label="tok/s">
      {s.models.slice(0, 3).map(m => <div key={JSON.stringify([m.source,m.provider,m.modelId])}>
        <i style={{background:resolveVendor(m.modelId, m.provider)?.accent ?? "#718594"}}/>
        <span>{modelDisplayName(m.modelId)}</span>
        <b>{formatTpsCompact(m.tps)}</b>
      </div>)}
    </div>}
    {s && (today || s.activeSessions > 0) && <div className="wing wing-today">
      {today && <div>{zh ? "今日" : "Today"} <b>{formatTokens(today.tokens)}</b></div>}
      <div><b>{s.activeSessions}</b> {zh ? "个活跃会话" : "active sessions"}</div>
    </div>}
    {s?.network && <div className="wing wing-devices">
      <strong>{deviceSummary(s.network,zh)}</strong>
      {s.network.devices.some(d=>d.included) && <small> tok/s</small>}
      <DeviceRates devices={s.network.devices} compact/>
    </div>}
    <SubscriptionList accounts={subscriptions(s)} locale={locale} now={s?.ts ?? 0} compact/>
    <Orbit history={history}/>

  </div>;
}
