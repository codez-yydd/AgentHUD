import type { CompiledRig } from "./rigModel";

// Some split illustrations leave strips of leg on the dress. The independent
// foot and lower bones are siblings, so even with FootLift=FootPoint=0 a hip
// shift separates those strips. Correct the compiled buffers, never the pack.
export function stabilizeLegSeams(rig: CompiledRig): "independent" | "shared" | null {
  const index = (name: string) => rig.bones.findIndex(b => b.name === name);
  const lower = index("lower"), foot = index("foot");
  if (lower < 0) return null;
  const legs = rig.parts.filter(p => p.name === "legwear" || p.name === "footwear");
  if (!legs.length) return null;
  const independent = foot >= 0 && rig.bones[lower].parent === rig.bones[foot].parent &&
    legs.every(p => p.bones.every((b,i) => !p.weights[i] || b === foot));
  const skirt = index("skirt"), hem = index("skirtHem");
  // Shared skirt weights are sampled on different triangulations for shoes
  // and stockings. Dampen only their common ankle region, including cloth.
  const shoes = legs.find(p => p.name === "footwear");
  if (!independent && (!shoes || legs.length < 2 || hem < 0 ||
      !legs.every(p => p.bones.includes(hem) && p.bones.includes(lower)))) return null;

  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const part of legs) {
    if (!independent && part !== shoes) continue;
    for (let i=0; i<part.vertices.length; i+=2) {
      const x = part.vertices[i], y = part.vertices[i+1];
      left = Math.min(left,x);
      right = Math.max(right,x);
      top = Math.min(top,y);
      bottom = Math.max(bottom,y);
    }
    if (independent) part.bones.fill(lower);
  }

  // Anchor the overlapping cloth to the same transform, fading back to the
  // pack's skirt physics outside the legs. Keep chest and arm weights intact.
  const margin = rig.canvasH * .075;
  for (const p of rig.parts) {
    if (p.name !== "bottomwear" && p.name !== "topwear" && (independent || !legs.includes(p))) continue;
    for (let v=0; v<p.vertexCount; v++) {
      const x = p.vertices[2*v], y = p.vertices[2*v+1];
      const distance = Math.hypot(Math.max(0,left-x,x-right), Math.max(0,top-y,y-bottom));
      const t = Math.max(0,(distance-margin)/(2*margin));
      if (t>=1) continue;
      const pin = (independent ? 1 : .5)*(1-t*t*(3-2*t));
      const start = v*p.influences, end = start+p.influences;
      let anchor = -1;
      for (let j=start; j<end; j++) if (p.bones[j] === lower) anchor = j;
      if (anchor < 0) continue;
      for (let j=start; j<end; j++) {
        if (p.bones[j] !== skirt && p.bones[j] !== hem) continue;
        const transfer = p.weights[j]*pin;
        p.weights[j] -= transfer;
        p.weights[anchor] += transfer;
      }
    }
  }
  return independent ? "independent" : "shared";
}
