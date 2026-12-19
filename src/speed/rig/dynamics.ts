// Adapted from Agent Speed, character/{springs,physics}.cpp.
// Copyright (c) 2026 zoefix. MIT license in public/agent-speed-LICENSE.txt.
import type { CompiledRig } from "./rigModel";

const response: [string, number, number][] = [
  ["Hip",1.9,.62], ["BodyAngleZ",1.8,.65], ["BodySway",1.8,.65],
  ["Lean",2,.6], ["Angle",2.2,.72], ["Shoulder.",3,.6],
  ["Arm.",2.6,.55], ["Forearm.",2.8,.5], ["Wrist.",3.2,.55],
  ["SkirtFlare",2,.45], ["TailSwish",2.4,.5], ["WingFlap",3,.5],
  ["Squash",5,.8], ["PosY",5,.8],
];

interface Input { slot:number; x:number; y:number }
interface Output { slot:number; segment:number; degrees:number }

function finite(value: unknown, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

// Anchor-relative coordinates. Each segment is constrained to its rest length.
// The previous position supplies velocity at a fixed 240 Hz integration step.
class Chain {
  private x: Float64Array;
  private y: Float64Array;
  private lastX: Float64Array;
  private lastY: Float64Array;
  private ready = false;

  constructor(private lengths:number[], private inputs:Input[], private outputs:Output[],
    private stiffness:number, private damping:number, private wind:number) {
    this.x = new Float64Array(lengths.length + 1);
    this.y = new Float64Array(this.x.length);
    this.lastX = this.x.slice();
    this.lastY = this.y.slice();
  }

  step(values: Float64Array, force:number) {
    let ax = 0, ay = 0;
    for (const {slot,x,y} of this.inputs) {
      ax += values[slot]*x;
      ay += values[slot]*y;
    }
    const {x,y,lastX,lastY,lengths} = this;
    const keep = Math.max(0, 1 - this.damping/240);
    for (let pass=0; pass<2; pass++) {
      x[0]=ax;
      y[0]=ay;
      let restY=ay;
      for (let i=1; i<x.length; i++) {
        const length=lengths[i-1];
        restY += length;
        if (!this.ready) {
          lastX[i]=x[i]=ax;
          lastY[i]=y[i]=restY;
        }
        const vx=(x[i]-lastX[i])*keep;
        const vy=(y[i]-lastY[i])*keep;
        lastX[i]=x[i];
        lastY[i]=y[i];
        const dx=x[i]+vx+(force*this.wind+this.stiffness*(ax-x[i]))/57600-x[i-1];
        const dy=y[i]+vy+(1400+this.stiffness*(restY-y[i]))/57600-y[i-1];
        const ratio=length/Math.max(1e-6, Math.hypot(dx,dy));
        x[i]=x[i-1]+dx*ratio;
        y[i]=y[i-1]+dy*ratio;
      }
      this.ready=true;
    }
    let parent=0;
    for (const {slot,segment:i,degrees} of this.outputs) {
      const angle=Math.atan2(x[i+1]-x[i],y[i+1]-y[i])*180/Math.PI;
      values[slot]=Math.tanh((angle-parent)/degrees);
      parent=angle;
    }
  }
}

function readChains(rig:CompiledRig) {
  const chains:Chain[]=[];
  if (!Array.isArray(rig.physics)) return chains;
  for (const spec of rig.physics.slice(0,32)) {
    if (!Array.isArray(spec?.segments) || !Array.isArray(spec.inputs) || !Array.isArray(spec.outputs)) continue;
    const lengths:number[]=spec.segments;
    if (!lengths.length || lengths.length>24 || !lengths.every(n=>finite(n)>0 && n<=10000)) continue;
    const inputs:Input[]=[], outputs:Output[]=[];
    for (const item of spec.inputs.slice(0,64)) {
      const slot=rig.paramIndex.get(item?.param);
      if (slot!==undefined) inputs.push({slot,x:finite(item.x),y:finite(item.y)});
    }
    for (const item of spec.outputs.slice(0,24)) {
      const slot=rig.paramIndex.get(item?.param);
      if (slot===undefined || !/^(Hair|Skirt|Tail|Wing|Ear)/.test(item.param) ||
          !Number.isInteger(item.segment) || item.segment<0 || item.segment>=lengths.length ||
          !(finite(item.degrees)>0)) continue;
      outputs.push({slot,segment:item.segment,degrees:item.degrees});
    }
    if (outputs.length) chains.push(new Chain(lengths,inputs,outputs,
      Math.min(500,Math.max(0,finite(spec.stiffness,30))),
      Math.max(0,finite(spec.damping,6)),Math.min(4,Math.max(0,finite(spec.wind)))));
  }
  return chains;
}

export class Dynamics {
  private chains:Chain[]=[];
  private springs:{id:string; slot:number; k:number; drag:number; value:number; velocity:number}[]=[];

  bind(rig:CompiledRig, carry:boolean) {
    const previous = new Map(carry ? this.springs.map(s => [s.id,s]) : []);
    this.chains=readChains(rig);
    this.springs=[];
    rig.params.forEach((param,slot)=>{
      const tuning=response.find(([name])=>param.id.startsWith(name));
      if (!tuning) return;
      const omega=2*Math.PI*tuning[1];
      const state=previous.get(param.id);
      this.springs.push({id:param.id,slot,k:omega*omega,drag:2*tuning[2]*omega,
        value:state?.value ?? param.def, velocity:state?.velocity ?? 0});
    });
  }

  step(values:Float64Array, time:number, wind:number) {
    for (const s of this.springs) {
      s.velocity += (s.k*(values[s.slot]-s.value)-s.drag*s.velocity)/120;
      s.value += s.velocity/120;
      values[s.slot]=s.value;
    }
    const gust=1+.35*Math.sin(7.3*time)+.2*Math.sin(13.1*time+1.7);
    for (const chain of this.chains) chain.step(values,1400*wind*gust);
  }
}
