import { useEffect, useState } from "react";
import { getSyncConfig, listRemoteDevices } from "../../api";
import { getSpeedHudSnapshot } from "../../speed/api";
import { formatTpsCompact } from "../../speed/format";
import { networkLabel } from "../../speed/network";
import type { SpeedHudConfig, SpeedHudSnapshot } from "../../speed/types";
import { useI18n } from "../../i18n";
import { ToggleSwitch } from "./controls";

export function LiveSpeedSettings({config, disabled, update}:{
  config: SpeedHudConfig;
  disabled: boolean;
  update: (patch: Partial<SpeedHudConfig>) => Promise<void>;
}) {
  const {t,locale}=useI18n();
  const [registered,setRegistered]=useState<{id:string;name:string}[]>([]);
  const [network,setNetwork]=useState<SpeedHudSnapshot["network"]>();
  const [error,setError]=useState(false);
  const enabled=!!config.liveSync;
  const scope=config.speedScope ?? "all";
  const selected=config.speedDevices ?? [];

  useEffect(()=>{
    if(!enabled) return;
    let stopped=false;
    let timer=0;
    async function poll() {
      try {
        const s=await getSpeedHudSnapshot();
        if (!stopped) setNetwork(s.network);
      } catch { if(!stopped) setNetwork({devices:[],status:"offline"}); }
      if(!stopped) timer=window.setTimeout(poll,1000);
    }
    void poll();
    return ()=>{stopped=true;window.clearTimeout(timer);};
  },[enabled]);

  useEffect(()=>{
    if(!enabled) return;
    let stopped=false;
    let timer=0;
    async function refresh() {
      try {
        const cfg=await getSyncConfig();
        const devices=cfg.enabled && cfg.device_id ? await listRemoteDevices() : [];
        if(!stopped) {
          setRegistered(devices.map(d=>({id:d.device_id,name:d.device_name})));
          setError(false);
        }
      } catch {
        if(!stopped) setError(true);
      }
      if(!stopped) timer=window.setTimeout(refresh,30000);
    }
    void refresh();
    return ()=>{stopped=true;window.clearTimeout(timer);};
  },[enabled,scope]);

  const online=network?.devices ?? [];
  const devices=[...online,...registered.filter(r=>!online.some(o=>o.id===r.id))];
  const local=online.find(d=>d.local);
  return <>
    <section className="db-set-row">
      <div className="db-set-row__text">
        <h2 className="db-set-row__title">{t("speedHud.live")}</h2>
        <p className="db-set-row__desc">{t("speedHud.liveHint")}</p>
      </div>
      <ToggleSwitch checked={enabled} disabled={disabled} title={t("speedHud.live")}
        onChange={liveSync=>void update({liveSync})}/>
    </section>
    {enabled && <section className="db-set-row db-set-row--block">
      <div className="db-set-row__text">
        <h2 className="db-set-row__title">{t("speedHud.scope")}</h2>
        <p className="db-set-row__desc">{networkLabel(network?.status ?? "connecting",locale==="zh")} · {t("speedHud.scopeHint")}</p>
      </div>
      <div className="db-seg db-set-seg" role="radiogroup" aria-label={t("speedHud.scope")}>
        {(["local","all","selected"] as const).map(key=>
          <button type="button" key={key} role="radio" aria-checked={scope===key}
            disabled={disabled || (key==="selected" && !devices.length)}
            className={"db-seg__btn"+(scope===key?" db-seg__btn--active":"")}
            onClick={()=>void update({speedScope:key,...(key==="selected" && !devices.some(d=>selected.includes(d.id)) ?
              {speedDevices:[local?.id ?? devices[0].id]}:{})})}>
            {t(`speedHud.scope.${key}`)}
          </button>)}
      </div>
      <div className="speed-device-grid">
        {devices.map(d=>{
          const live=online.find(o=>o.id===d.id);
          const checked=scope==="local"?!!live?.local:scope==="all" || selected.includes(d.id);
          return <label key={d.id} className="speed-device-option">
            <input type="checkbox" checked={checked}
              disabled={disabled || scope!=="selected" || (checked && devices.filter(x=>selected.includes(x.id)).length<=1)}
              onChange={()=>void update({speedDevices:checked?selected.filter(id=>id!==d.id):[...selected,d.id]})}/>
            <span>{d.name || d.id.slice(0,8)} {live?.local && "("+t("speedHud.local")+")"}</span>
            <strong>{live?(live.estimated?"≈":"")+formatTpsCompact(live.tps)+" tok/s":t("speedHud.offline")}</strong>
          </label>;
        })}
      </div>
      {error && <p className="db-set-row__desc">{t("speedHud.deviceError")}</p>}
    </section>}
  </>;
}
