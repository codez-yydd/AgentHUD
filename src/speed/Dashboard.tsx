import { memo, useState } from "react";
import { EnergyRing } from "./EnergyRing";
import { SpeedDigits } from "./SpeedEffects";
import type { PoseBand, SpeedHudSnapshot } from "./types";
import type { SpeedT } from "./i18n";
import { formatMoney, formatMs, formatTokens, formatTps, modelDisplayName } from "./format";
import { subscriptions, SubscriptionList } from "./Subscriptions";
import { IconBolt, IconCalendar, IconCoin, IconLayers, IconShield } from "./components";
import { DeviceRates, deviceSummary } from "./DeviceRates";
import "./dashboard.css";


// A fixed scale avoids jumps as old peaks leave the history window.
const leds = Array.from({length:51},(_,i)=> {
  const deg = -133 + i*266/50;
  return {deg, color: "hsl("+(171+i*2.65)+" 94% 71%)"};
});

const Dial = memo(function Dial({target,speed,estimated,reduced,status,history}:{
  target:number; speed:number; estimated:boolean; reduced:boolean; status:string; history:number[];
}) {
  const level = Math.min(50, Math.sqrt(speed/300)*50);
  const peak = Math.max(1,...history);
  const trace=history.map((v,i)=>[134+i*132/Math.max(1,history.length-1),323-v/peak*24].join(",")).join(" ");
  return <div className="orb" data-tauri-drag-region="">
    <EnergyRing speed={speed} reduced={reduced}/>
    <svg className="orb-scale" viewBox="0 0 400 400" aria-hidden="true">
      <defs>
        <linearGradient id="wave"><stop stopColor="#54f8d6"/><stop offset="1" stopColor="#ba8cff"/></linearGradient>
        <radialGradient id="spark"><stop stopColor="#fff"/><stop offset=".24" stopColor="#e8faff" stopOpacity=".6"/><stop offset="1" stopColor="#d6bcff" stopOpacity="0"/></radialGradient>
      </defs>
      <circle cx="200" cy="200" r="186" fill="none" stroke="url(#wave)" strokeOpacity=".57"/>
      <circle cx="200" cy="200" r="139" fill="none" stroke="url(#wave)" strokeDasharray="42 5 2 5" strokeOpacity=".4"/>
      <path d="M183 82h10l5-8 5 15 5-7h9" fill="none" stroke="#a2edff" strokeWidth="3" opacity=".8"/>
      <g fill="none" stroke="#657199" strokeOpacity=".35" strokeWidth="1.5">
        <path d="M93 300 A147 147 0 1 1 307 300"/>
        <circle cx="200" cy="200" r="180" strokeDasharray="1 5"/>
      </g>
      {speed>0 && <path d="M81.52 310.48 A162 162 0 1 1 318.48 310.48" pathLength="50"
        stroke="url(#wave)" strokeWidth="22" strokeDasharray={level+" 50"} fill="none" opacity=".24" style={{filter:"blur(10px)"}}/>}
      {leds.map(({deg,color},i)=><g key={i} transform={"rotate("+deg+" 200 200)"}>
        <rect x="196" y="27" width="8" height="22" rx="1.6" fill="#28334c"/>
        <rect x="196" y="27" width="8" height="22" rx="1.6" fill={color}
          opacity={speed ? Math.min(1,Math.max(0,level-i+1)) : .16}/>
      </g>)}
      <g transform={"rotate("+(-133+level*266/50)+" 200 200)"}>
        <circle cx="200" cy="38" r={speed?19:12} fill="url(#spark)"/>
        <rect x="196" y="24" width="8" height="28" rx="2" fill="#f8ffff"/>
      </g>
      <path d="M120 334Q200 373 280 334" fill="none" stroke="url(#wave)" strokeOpacity=".6" strokeWidth="2"/>
      {peak>1 && history.length>4 ? <polyline points={trace} fill="none" stroke="url(#wave)" strokeWidth="3" strokeLinejoin="round"/> :
        <g fill="url(#wave)"><circle cx="186" cy="321" r="3"/><circle cx="200" cy="321" r="4"/><circle cx="214" cy="321" r="3"/></g>}
    </svg>
    <div className="orb-readout">
      <SpeedDigits target={target} estimated={estimated} reduced={reduced}/>
      <span>tok/s</span><b>{status}</b>
    </div>
  </div>;
});

interface Props {
  snapshot: SpeedHudSnapshot | null;
  speed: number;
  history: number[];
  band: PoseBand;
  locale: "zh" | "en";
  t: SpeedT;
  preview: boolean;
  reduced: boolean;
}

export function Dashboard({snapshot:s, speed, history, band, locale, t, preview, reduced}:Props) {
  const [byDevice,setByDevice]=useState(false);
  const [details,show] = useState(false);
  const zh = locale==="zh";
  const today = s?.today;
  const models = s?.models ?? [];
  const accounts = subscriptions(s);
  const running = speed>.05;
  const showModels = !!s?.network || models.length>0 || !accounts.length;
  const devices=byDevice && s?.network;
  const price = today && today.tokens ? formatMoney(today.cost*1e6/today.tokens,today.currency) : "—";
  const stats = [
    [<IconCalendar/>, zh?t("card.today"):"Tokens today", formatTokens(today?.tokens), t("today.tokens")],
    [<IconCoin/>, zh?"今日费用":"Cost today", formatMoney(today?.cost,today?.currency), s?.outputUsdPerSec != null ? (zh?"输出 ":"Output ")+"≈"+formatMoney(s.outputUsdPerSec,"USD")+"/s" : t("cost.perM")+"  "+price],
    [<IconBolt/>, t("perf.ttft"), formatMs(s?.performance.ttftAvgMs), t("perf.samples",{n:s?.performance.ttftSamples??0})],
  ] as const;
  const label=details ? (zh?"返回速度表":"Back to gauge") : (zh?"查看模型与额度":"Models and quota");
  const name=models[0] ? modelDisplayName(models[0].modelId) : t("status.subIdle");
  return <>
    {!details && <Dial target={s?.totalTps ?? 0} speed={running?speed:0} history={history} estimated={!!s?.estimated}
      status={t(running ? `status.${band}` : "status.idle")} reduced={reduced}/>}
    {details && <main className="dash-panel" data-tauri-drag-region="">
      <header>
        <strong>{s?.estimated && running?"≈ ":""}{formatTps(s?.totalTps ?? 0)} tok/s</strong>
        <span className="dash-model">{name}</span>
      </header>
      <div className="dash-stats">
        {stats.map(([icon,label,value,hint])=><div key={label}>
          {icon}<span>{label}</span><strong>{value}</strong><small>{hint}</small>
        </div>)}
      </div>
    <div className="dash-lists">
      {showModels && <section>
        <h3><IconLayers/>{s?.network ? <button className="dash-switch" type="button" onClick={()=>setByDevice(v=>!v)}>
          {devices ? (zh?"设备速度":"Devices") : t("card.models")} ⇄
        </button> : t("card.models")}<small>{!devices && models.length>4?"+"+(models.length-4)+" · ":""}tok/s</small></h3>
        {devices ? <DeviceRates devices={devices.devices}/> : <>
        {!models.length && <p>{t("models.empty")}</p>}
        {models.slice(0,4).map((m,i)=><div className="dash-row" key={i} title={m.modelId+" · "+m.source+" · "+t("models.concurrency",{n:m.streams})}>
          <span>{modelDisplayName(m.modelId)}</span><b>{m.estimated?"≈ ":""}{formatTps(m.tps)}</b>
          <i><em style={{width:100*m.tps/Math.max(.01,...models.map(a=>a.tps))+"%"}}/></i>
        </div>)}
        </>}
      </section>}
      <section>
        <h3><IconShield/>{t("card.quota")}<small>{zh?"已用 / 余额":"Used / balance"}</small></h3>
        {!accounts.length && <p>{t("quota.empty")}</p>}
        <SubscriptionList accounts={accounts} locale={locale} now={s?.ts ?? 0}/>
      </section>
    </div>
    <footer>{s?.network && <small>{deviceSummary(s.network,zh)}</small>}{t("today.active")} <b>{s?.activeSessions??0}</b> <span/> {t("today.streams")} <b>{s?.activeStreams??0}</b></footer>
    </main>}
    <button type="button" className="orb-label" aria-label={label} title={label} aria-expanded={details} onClick={()=>show(!details)}>
      {details ? <strong>{label}</strong> : <>
        <strong>{name}</strong>
        {s?.network && <span className="dash-network">{deviceSummary(s.network,zh)}</span>}
        <span className="dash-summary">{zh?"今日":"Today"} {formatTokens(today?.tokens)} · {formatMoney(today?.cost,today?.currency)}
          <small>{t("today.active")} {s?.activeSessions??0} · {t("today.streams")} {s?.activeStreams??0}</small>
        </span>
      </>}
      <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M6 9l6 6 6-6"/></svg>
    </button>
    {preview && <small className="orb-preview">{t("badge.preview")}</small>}
  </>;
}
