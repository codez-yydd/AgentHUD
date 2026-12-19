import { memo, useEffect, useRef } from "react";

// The filaments share a continuous phase. A new speed changes their velocity,
// never their position, so a burst of output doesn't restart the animation.
const count = 192;
const polar = Array.from({ length: count }, (_, i) => {
  const a = (i / count) * Math.PI * 2;
  return { a, x: Math.cos(a), y: Math.sin(a) };
});

export const EnergyRing = memo(function EnergyRing({ speed, reduced }: {
  speed: number;
  reduced: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const intensity = useRef(0);
  intensity.current = Math.min(1, Math.sqrt(speed / 240));
  const active = speed > 0;

  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx) return;
    let phase = 0, last = 0, frame = 0;
    const light = ctx.createLinearGradient(45, 362, 355, 38);
    light.addColorStop(0, "#26ffdd");
    light.addColorStop(.35, "#22cdff");
    light.addColorStop(.63, "#8864ff");
    light.addColorStop(1, "#ff58ed");

    function draw(now: number) {
      if (!reduced && active) frame = requestAnimationFrame(draw);
      if (last && now - last < 30) return;
      const energy = intensity.current;
      phase += Math.min(.06, (now - last) / 1000) * (.8 + 2.7 * energy);
      last = now;
      const c = ctx!;
      c.clearRect(-30, -30, 460, 460);
      c.globalCompositeOperation = "lighter";
      c.strokeStyle = light;
      // A soft outer ribbon and fine strands travel in opposite directions.
      for (let k = 0; k < 9; k++) {
        c.beginPath();
        for (const { a, x, y } of polar) {
          const wave = Math.sin(4*a + phase + k*.35)
            + .55*Math.sin(7*a - phase*1.4 + k*.85)
            + .28*Math.sin(13*a + phase*2 + k*.4);
          const r = 195 + (1 + 6*energy)*wave;
          c.lineTo(200 + r*x, 200 + r*y);
        }
        c.closePath();
        c.globalAlpha = (.32 + .68*energy) * (k === 0 ? .85 : k < 6 ? .31 : .07);
        c.lineWidth = k === 0 ? 2 : k < 6 ? 1 : 11;
        c.stroke();
      }
      if (!active) return;
      // Highlight points orbit on the same transparent surface as the rim.
      c.fillStyle = light;
      for (let i=0; i<42; i++) {
        const age = (phase*.24 + i*.618) % 1;
        const angle = i*2.4 + phase*.32 + age*.28;
        const radius = 191 + 33*age;
        const size = (i%6 === 0 ? 2.2 : 1.2)*Math.sin(age*Math.PI);
        c.globalAlpha = .3 + .7*energy;
        c.beginPath();
        c.arc(200+Math.cos(angle)*radius, 200+Math.sin(angle)*radius, size, 0, Math.PI*2);
        c.fill();
      }
    }

    const resize = () => {
      const pixels = Math.max(64, Math.min(920, Math.round(el.getBoundingClientRect().width * devicePixelRatio)));
      el.width = el.height = pixels;
      const scale = pixels/460;
      ctx.setTransform(scale,0,0,scale,30*scale,30*scale);
      cancelAnimationFrame(frame);
      last = 0;
      draw(performance.now());
    };
    resize();
    window.addEventListener("resize",resize);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize",resize);
    };
  }, [active, reduced]);

  return <canvas className="orb-energy" ref={canvas} aria-hidden="true"/>;
});
