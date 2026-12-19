import { useEffect, useState } from "react";
import { formatCountdown, formatMoney } from "./format";
import { maskAccountText } from "./mask";
import type { QuotaAgent, SpeedHudSnapshot } from "./types";

const names: Record<string,string> = {
  codex: "Codex", claude: "Claude", zai: "Z.ai", kimi: "Kimi",
  dsh: "DSH", opencodego: "OpenCode", minimax: "MiniMax",
  cursor: "Cursor", copilot: "Copilot", gemini: "Gemini",
};

export function subscriptions(snapshot: SpeedHudSnapshot | null) {
  return (snapshot?.quota?.agents ?? []).filter(a =>
    a.quotas.length || a.balance || a.status === "unavailable"
  );
}

function Subscription({agent, zh, now, compact}: {
  agent: QuotaAgent; zh: boolean; now: number; compact: boolean;
}) {
  const [selected, select] = useState<string>();
  const {source, account, plan, quotas, balance} = agent;
  const label = (names[source] ?? source) + (account ? " · " + maskAccountText(account) : "");
  const window = quotas.find(w => w.key === selected)
    ?? (compact ? quotas.find(w => w.key === "weekly") : undefined) ?? quotas[0];
  const reset = window && formatCountdown(window.resetAt, now);
  const pct = window && Math.max(0,Math.min(100,window.usedPct));
  const value = window ? Math.round(pct)+"%" : balance ? formatMoney(balance.amount,balance.currency) : "—";
  const period = window ? (window.key === "weekly" ? "7d" : zh ? window.labelZh : window.labelEn)
    : balance ? (zh ? "余额" : "Balance") : (zh ? "暂不可用" : "Unavailable");
  const detail = quotas.map(w => [
    zh ? w.labelZh : w.labelEn, Math.round(w.usedPct)+"%", formatCountdown(w.resetAt,now),
  ].join(" ")).join("\n");
  const title = [label, plan, zh ? "已用额度" : "Quota used", detail || value,
    quotas.length>1 && (zh ? "点击切换额度周期" : "Click to change period")].filter(Boolean).join("\n");
  const bar = window && <i style={{background:compact?"#23283127":undefined}}>
    <em style={{width:pct+"%",background:pct>=85?"#e65f59":pct>=60?"#e9a334":compact?"#0bb496":"#63e5c1"}}/>
  </i>;
  const content = compact ? <>
    <div className="quota-name"><span>{label}</span>{plan && <small>{plan}</small>}</div>
    <div className="quota-reading"><small>{period}</small>{bar}<b>{value}</b>{reset && <small>{reset}</small>}</div>
  </> : <>
    <span>{label}</span><small>{period}{reset && " · "+reset}</small><b>{value}</b>{bar}
  </>;
  const className = compact ? "quota-entry" : "dash-row";
  return quotas.length>1
    ? <button type="button" className={className} title={title}
        onClick={()=>select(quotas[(quotas.indexOf(window)+1)%quotas.length].key)}>{content}</button>
    : <div className={className} title={title} data-tauri-drag-region="">{content}</div>;
}

export function SubscriptionList({accounts,locale,now,compact=false}:{
  accounts:QuotaAgent[]; locale:"zh"|"en"; now:number; compact?:boolean;
}) {
  const pages=Math.ceil(accounts.length/4);
  const [page,setPage]=useState(0);
  const [hover, setHover]=useState(false);
  const [focus, setFocus]=useState(false);
  const current=page<pages?page:0;
  const zh=locale==="zh";
  useEffect(()=>{
    if (page>=pages) setPage(0);
    if (pages<=1 || hover || focus) return;
    const timer=window.setInterval(()=>setPage(p=>(p+1)%pages),7000);
    return ()=>window.clearInterval(timer);
  },[pages,hover,focus,page]);
  if (!pages) return null;
  return <div className={compact?"wing wing-quota":"dash-subscriptions"}
    onMouseEnter={()=>setHover(true)} onMouseLeave={()=>setHover(false)}
    onFocus={()=>setFocus(true)} onBlur={()=>setFocus(false)}>
    {pages>1 && <button type="button" className="quota-page"
      aria-label={zh?"下一页订阅":"Next subscriptions"} onClick={()=>setPage((current+1)%pages)}>
      {current+1}/{pages} ›
    </button>}
    {accounts.slice(current*4,current*4+4).map(agent=>
      <Subscription key={agent.id} agent={agent} now={now} zh={zh} compact={compact}/>
    )}
  </div>;
}
