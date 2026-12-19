import { useEffect, useState } from "react";
import type { SpeedDevice, SpeedHudSnapshot } from "./types";
import { formatTpsCompact } from "./format";
import { networkLabel } from "./network";

export function deviceSummary(network: SpeedHudSnapshot["network"], zh: boolean) {
  if (!network) return "";
  if (!["http","ws"].includes(network.status)) return networkLabel(network.status,zh);
  const count=network.devices.filter(d=>d.included).length;
  return zh ? count+" 台在线" : count+" online";
}

export function DeviceRates({devices,compact=false}:{devices:SpeedDevice[];compact?:boolean}) {
  const active=devices.filter(d=>d.included);
  const peak=Math.max(1,...active.map(d=>d.tps));
  const [page,setPage]=useState(0);
  const pages=Math.ceil(active.length/4);
  useEffect(()=>{
    if(pages<2) return;
    const timer=window.setInterval(()=>setPage(n=>(n+1)%pages),6000);
    return ()=>window.clearInterval(timer);
  },[pages]);
  const offset=page<pages?page*4:0;
  return <>{active.slice(offset,offset+4).map(d=>
    <div key={d.id} className={compact?"wing-device":"dash-row"} data-tauri-drag-region="" title={d.name}>
      <span>{d.name || d.id.slice(0,8)}</span>
      <b>{d.estimated?"≈":""}{formatTpsCompact(d.tps)}</b>
      {!compact && <i><em style={{width:100*d.tps/peak+"%"}}/></i>}
    </div>)}</>;
}
