// Adapted from Agent Speed's moves.cpp and hud_wings.cpp.
// Copyright (c) 2026 zoefix, MIT. See public/agent-speed-LICENSE.txt.
import type { SpeedCharacterPack } from "../types";
import { Dynamics } from "./dynamics";
import { defaultParams, partOpacity, setParam, type CompiledRig } from "./rigModel";

// Sample the visible mesh at the vertical span of each card. Only recompute on
// a pose change. Leave room for the reach of the arms and the card's drift.
export function placeWings(canvas: HTMLCanvasElement, rig: CompiledRig) {
  const root = canvas.closest<HTMLElement>(".speed-hud");
  if (!root) return;
  const neutral = defaultParams(rig);
  const spans = [
    ["perf", 170, 74, -1, 164], ["cost", 244, 54, -1, 155], ["devices", 310, 112, -1, 134],
    ["speed", 133, 84, 1, 195], ["models", 224, 74, 1, 168],
    ["today", 298, 54, 1, 183], ["quota", 353, 166, 1, 134],
  ] as const;
  const edges = spans.map((): number => 0);
  const scale = 484 / Math.max(rig.canvasW, rig.canvasH);
  for (const part of rig.parts) {
    if (partOpacity(part, neutral) < .02) continue;
    for (let i = 0; i < part.vertices.length; i += 2) {
      const x = (part.vertices[i] - rig.canvasW / 2) * scale;
      const y = 299 + (part.vertices[i+1] - rig.canvasH / 2) * scale;
      for (let j = 0; j < spans.length; j++) {
        const [, top, height, side] = spans[j];
        if (y >= top - 12 && y <= top + height + 12) edges[j] = Math.max(edges[j], x * side);
      }
    }
  }
  spans.forEach(([key,,, ,limit], i) => {
    root.style.setProperty("--" + key + "-gap", Math.round(Math.min(limit, Math.max(70, edges[i]+10))) + "px");
  });
}

function smooth(x: number) {
  const v = Math.max(0, Math.min(x, 1));
  return v*v*(3-2*v);
}

function hold(t: number, start: number, rise: number, end: number, fall: number) {
  return smooth((t-start)/rise) * (1-smooth((t-end)/fall));
}

// Band curves adapted from Agent Speed character/rhythm.cpp (MIT, zoefix).
// The clock is independent of render frequency. A new rig gets new physics
// anchors but keeps the beat and the direction of the current weight shift.
const tempo: Record<string, number> = {idle:56, cruise:84, boost:104, overdrive:124, redline:140};

function factor(v: number | undefined) {
  return typeof v==="number" && Number.isFinite(v) ? Math.max(0,Math.min(4,v)) : 1;
}

export class CharacterMotion {
  private dynamics = new Dynamics();
  private rig?: CompiledRig;
  private time = 0;
  private beat = 0;
  private bpm = 56;
  private energy = 0;
  private remainder = 0;
  private frozen = false;
  private resting = true;
  private readonly profile;

  constructor(profile?: SpeedCharacterPack["motion"]) {
    this.profile = {
      tempo:Math.max(.25,factor(profile?.tempo)), sway:factor(profile?.sway),
      energy:factor(profile?.energy), bounce:factor(profile?.bounce), seated:profile?.seated===true,
    };
  }

  update(rig:CompiledRig, values:Float64Array, pose:string, intensity:number, elapsed:number,
    reduced=false, frozenTime:number|null=null) {
    const changed=this.rig!==rig;
    const sleeping=pose==="sleepy" || intensity===0;
    const band=sleeping ? "idle" : pose;
    if (changed || reduced || frozenTime!==null || this.frozen) {
      this.rig=rig;
      this.dynamics.bind(rig, changed && !this.resting && !sleeping && !reduced && !this.frozen && frozenTime===null);
      this.remainder=0;
    }
    this.resting=sleeping;
    this.frozen=frozenTime!==null;
    const targetBpm=(tempo[band] ?? 84)*this.profile.tempo;
    if (reduced) {
      this.resetValues(rig,values);
      if (sleeping) rest(rig,values,0,true);
      return;
    }
    if (frozenTime!==null) {
      // Deterministic seeking for the preview. Warm up at most two seconds.
      this.energy=intensity;
      this.bpm=targetBpm;
      elapsed=Math.min(2,Math.max(0,frozenTime));
      this.time=frozenTime-elapsed;
      this.beat=this.time*this.bpm/60;
    }
    this.remainder += Math.min(frozenTime===null ? .1 : 2, Math.max(0,elapsed));
    let steps=Math.floor(this.remainder*120+1e-8);
    this.remainder-=steps/120;
    if (!steps && (changed || this.frozen)) steps=1;
    for (let i=0; i<steps; i++) {
      this.bpm+=(targetBpm-this.bpm)*.01;
      this.energy+=(intensity-this.energy)*(2.5/120);
      this.time+=1/120;
      this.beat+=this.bpm/7200;
      this.resetValues(rig,values);
      if (sleeping) rest(rig,values,this.time,false);
      else this.groove(rig,values,band);
      const wind=sleeping ? 0 : Math.min(1,1.05*this.energy**1.2);
      setParam(rig,values,"Wind",wind);
      this.dynamics.step(values,this.time,wind);
    }
  }

  private resetValues(rig:CompiledRig,values:Float64Array) {
    for (let i=0;i<rig.params.length;i++) values[i]=rig.params[i].def;
  }

  private groove(rig:CompiledRig, values:Float64Array, band:string) {
    const put=(id:string,v:number)=>setParam(rig,values,id,v);
    const {sin,cos,PI}=Math;
    const t=this.time, b=this.beat*PI;
    const {seated,energy,sway,bounce}=this.profile;
    const fast=band==="redline", drive=band==="overdrive", slow=band==="cruise";
    const strength=.87+.18*this.energy+.055*sin(.83*t);
    const shift=sin(b)*strength;
    const up=Math.abs(sin(b));
    const hit=(1-up)**4;
    const cycle=t%19;
    const tilt=hold(cycle,.4,.5,2,.6);
    const glance=hold(cycle,4,.4,5,.55)-hold(cycle,5.15,.45,6.3,.5);
    const bow=hold(cycle,8,.5,9.2,.6)*(slow ? 1 : .35);
    const wave=hold(cycle,11,.5,12.85,.55);
    const curtsy=hold(cycle,15,.5,16.3,.7)*(slow ? 1 : .45);
    const blink=hold(t%4.65,3.82,.065,3.90,.12)+hold(t%9.3,4.13,.055,4.2,.1);
    if (cycle>11.3 && cycle<12.75 && blink<.1) put("Var.expr-smile",1);
    else if (cycle>15.5 && cycle<16.2) put("Var.expr-shy",1);
    else if (this.energy>.68 && cycle>5.6 && cycle<6.4) put("Var.expr-excited",1);

    // Shift the pelvis first, counter-rotate the chest, then let the head
    // settle. Horizontal and vertical acceleration peak at different times.
    if (!seated) {
      const lift=slow ? 0 : fast ? .10 : drive ? .06 : .035;
      const compression=slow ? 0 : fast ? .45 : drive ? .35 : .22;
      put("Hip",sway*((slow ? .35 : fast ? .38 : drive ? .5 : .45)*shift+.09*tilt-.12*curtsy));
      put("Lean",sway*((drive ? .12 : fast ? .1 : .045)*sin(b-.34)-.10*glance));
      put("BodySway",.1*sway*sin(b-.52));
      put("PosY", Math.min(.085,bounce*lift*up));
      put("Squash", Math.min(.13,bounce*(lift*2*up-compression*hit))-.13*bow-.14*curtsy);
      put("SkirtFlare",bounce*((slow ? .05 : fast ? .4 : drive ? .25 : .12)*(1+.65*up)+.32*curtsy));
    }
    put("BodyAngleZ",-sway*(slow ? .22 : drive ? .40 : fast ? .35 : .30)*shift-.1*tilt);
    put("AngleZ",sway*(slow ? .14*sin(b+.7) : (fast ? .35 : drive ? -.35 : -.25)*shift)
        +.42*tilt+.18*curtsy-.25*wave+.08*sin(t*1.4));
    put("AngleY",.1*this.energy-.14*hit-.7*bow-.5*curtsy+.06*cos(2*b));
    put("AngleX",-.16+.2*sin(t*.89)-.45*glance+.18*tilt);
    put("EyeBallX",.4*tilt-.78*glance+.2*sin(t*.89));
    put("EyeBallY",.13*cos(t*1.27)-.28*bow);
    put("Breath",.5-.5*cos(1.65*t));
    put("TailSwish",(.18+.3*this.energy)*sway*sin(b+.5));
    const free=rig.landmarks.objectSide==="left" ? "right" : "left";
    for (const side of ["left","right"]) {
      const open=side===free;
      const sign=open ? 1 : -1;
      const greet=open ? wave : 0;
      const arm=slow ? .08 : drive ? .35 : fast ? .12 : .25;
      put("Shoulder."+side, energy*((fast ? .28 : 0)+sign*(fast ? .2 : arm)*shift-.18*bow-.2*curtsy+.32*greet));
      put("Arm."+side,energy*((fast ? .36 : .06)+(open ? 1 : .55)*arm*shift+.32*greet));
      put("Forearm."+side,energy*((open ? 1 : .4)*(-.25*this.energy-.18*sin(b-.32))+.55*greet*sin(8*t)));
      put("Wrist."+side,energy*(.22*sin(b-.9)*this.energy+.45*greet*sin(8*t-1)));
      put("Spread."+side,greet*.6);
      const slot=rig.paramIndex.get("EyeOpen."+side);
      if (slot!==undefined) values[slot]=rig.params[slot].def*(1-blink)*(1-.42*bow);
    }
  }
}

function rest(rig:CompiledRig, values:Float64Array, time:number, reduced:boolean) {
  if (!setParam(rig,values,"Var.expr-sleepy",1)) {
    setParam(rig,values,"EyeOpen.left",.05);
    setParam(rig,values,"EyeOpen.right",.05);
  }
  if (reduced) return;
  const breath=.5-.5*Math.cos(time*1.3);
  setParam(rig,values,"Breath",breath);
  setParam(rig,values,"AngleY",-.12-.16*breath);
  setParam(rig,values,"AngleZ",.09*Math.sin(time*.65));
  setParam(rig,values,"TailSwish",.1*Math.sin(time*.76));
}
