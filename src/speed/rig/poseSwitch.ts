// Timing and envelope keys adapted from Agent Speed PoseSwitch.cs.
// Copyright (c) 2026 zoefix, MIT. See public/agent-speed-LICENSE.txt.
import { setParam, type CompiledRig } from "./rigModel";

const hop = [[0,0],[.08,-.25],[.18,.35],[.36,.1],[.46,-.3],[.52,0]];
const lift = [[0,0],[.12,0],[.3,.07],[.46,0]];
const flare = [[0,0],[.2,.7],[.4,.5],[.7,0]];

function sample(keys: number[][], t: number) {
  for (let i=1; i<keys.length; i++) {
    const [end,b] = keys[i];
    if (t>end) continue;
    const [start,a] = keys[i-1];
    const k = Math.max(0,(t-start)/(end-start));
    return a+(b-a)*k*k*(3-2*k);
  }
  return 0;
}

export function canTurn(rig: CompiledRig) {
  const spin = rig.paramIndex.get("Spin");
  return spin !== undefined && rig.bones.some(b => b.drivers.some(d => d.param===spin));
}

export function applyTurn(rig: CompiledRig, values: Float64Array, t: number) {
  // Keep a narrow silhouette even if the renderer dwells on the swap frame.
  const spin = t < .2 ? .235*(t/.2)**2 : 1-.235*Math.max(0,1-(t-.2)/.32)**3;
  setParam(rig,values,"Spin",t>=.52 ? 0 : spin);
  const read = (id:string) => values[rig.paramIndex.get(id) ?? -1] ?? 0;
  setParam(rig,values,"Squash",read("Squash")+sample(hop,t));
  setParam(rig,values,"PosY",Math.max(read("PosY"),sample(lift,t)));
  setParam(rig,values,"SkirtFlare",Math.max(read("SkirtFlare"),sample(flare,t)));
}
