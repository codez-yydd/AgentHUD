import { memo, useEffect, useRef, useState } from "react";
import { intensityForTps } from "./speedModel";

// Timing adapted from Agent Speed's Odometer and CharacterParticles.
// Copyright (c) 2026 zoefix, MIT (public/agent-speed-LICENSE.txt).
const HOLD = 200;
const ROLL = 120;

function readout(value: number) {
  return value > 0 && value < .95 ? value.toFixed(1) : String(Math.round(value));
}

export const SpeedDigits = memo(function SpeedDigits({ target, estimated, reduced }: {
  target: number; estimated: boolean; reduced: boolean;
}) {
  const value = useRef(0);
  const lastChange = useRef(0);
  const [digits, setDigits] = useState({ now: "0", old: "0", up: true });

  useEffect(() => {
    const destination = Number.isFinite(target) ? Math.max(0, target) : 0;
    if (reduced) {
      value.current = destination;
      const now = readout(destination);
      setDigits({ now, old: now, up: true });
      return;
    }
    let frame = 0;
    let last = performance.now();
    function tick(time: number) {
      const dt = Math.max(0, time - last);
      last = time;
      value.current += (destination - value.current) * Math.min(1, dt * .007);
      if (Math.abs(value.current - destination) < .05) value.current = destination;
      if (time - lastChange.current >= HOLD) {
        const now = readout(value.current);
        lastChange.current = time;
        setDigits(d => d.now === now ? d : { now, old: d.now, up: Number(now) > Number(d.now) });
        if (value.current === destination) return;
      }
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [target, reduced]);

  const text = digits.now;
  return <strong className="speed-digits" data-reading={text} aria-label={(estimated ? "≈" : "") + text}
    style={{fontSize: text.length > 4 ? 26 : text.length > 3 ? 34 : 39}}>
    {estimated && <small>≈</small>}
    {Array.from(text, (digit, i) => {
      const place = text.length - i;
      const old = digits.old[digits.old.length - place];
      const roll = !reduced && old && old !== digit && !digits.old.includes(".") && !text.includes(".");
      return <span key={place} aria-hidden="true" className="speed-place">
        <span key={digit} className={roll ? digits.up ? "roll-up" : "roll-down" : ""}
          style={{animationDuration: ROLL + "ms"}}>
          {roll && <span className="speed-out">{old}</span>}{digit}
        </span>
      </span>;
    })}
  </strong>;
});

// Independent particle lifetimes prevent simultaneous blinking or a visible
// restart on a speed change. Keep the center clear for the face and body.
export const Sparkles = memo(function Sparkles({ speed, reduced }: {speed: number; reduced: boolean}) {
  const host = useRef<HTMLDivElement>(null);
  const intensity = useRef(0);
  intensity.current = intensityForTps(speed);
  useEffect(() => {
    const layer = host.current;
    if (!layer || reduced) return;
    let timer: number | undefined;
    let next = 0;
    let slot = 0;
    const between = (a:number,b:number) => a + Math.random()*(b-a);
    function spawn() {
      if (!layer || layer.childElementCount >= 26) return;
      const energy = intensity.current;
      const star = document.createElement("i");
      // Spread points around the silhouette, concentrating them in the open
      // sky over the shoulders, away from the floating readouts.
      const direction = slot++ % 2 ? -1 : 1;
      const high = slot % 5 < 3;
      const y = high ? between(62, direction === 1 ? 137 : 170) : between(185, 491);
      const radius = high ? between(75,244) : between(80,164);
      const w = between(10,24) * (.90 + .24*energy);
      const life = between(1150,1950);
      const x = 330 + direction*radius;
      const dx = between(-13,13);
      const dy = between(-32,-8);
      const rotation = between(-28,28);
      star.style.cssText = `left:${x}px;top:${y}px;width:${w}px;height:${w}px;color:${Math.random() < .5 ? "#acfff0" : "#fff2ce"}`;
      layer.appendChild(star);
      const phase = Math.random() * Math.PI;
      const keys = Array.from({length: 17}, (_,i) => {
        const t = i / 16;
        const pulse = Math.sin(t*life*.009 + phase) ** 2;
        return { opacity: Math.min(1, t/.15, (1-t)/.30) * (.55 + .45*pulse),
          transform: `translate(${dx*t}px,${dy*t}px) rotate(${rotation*(t-.5)}deg) scale(${.62+.44*pulse})` };
      });
      const animation = star.animate(keys, {duration:life});
      animation.onfinish = () => star.remove();
    }
    function schedule() {
      if (document.hidden) return;
      const time = performance.now();
      if (time >= next) {
        spawn();
        const v = intensity.current;
        next = time + between(.7,1.3) * (v ? 1000/(6+16*v) : 225);
      }
      timer = window.setTimeout(schedule, Math.min(120, Math.max(30,next-time)));
    }
    function reset() {
      window.clearTimeout(timer);
      layer?.replaceChildren();
      next = 0;
      schedule();
    }
    schedule();
    document.addEventListener("visibilitychange", reset);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", reset);
      layer.replaceChildren();
    };
  }, [reduced]);
  return <div className="speed-sparkles" ref={host} aria-hidden="true" />;
});
