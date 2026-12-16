// Offline notification timing/priority regression through notifyPulse.ts.
import assert from "node:assert/strict";
import { withDesktopModule } from "./desktop-ssr-loader.mjs";

await withDesktopModule("/src/island/notifyPulse.ts", ({
  NOTIFY_ACTIVITY_MS,
  NOTIFY_CODE_ACTIVITY_MS,
  NOTIFY_LEAD_MS,
  NOTIFY_PULSE_MS,
  NOTIFY_WAVE_MS,
  decideNotifyReaction,
  joinNotifyWave,
  notifyActivityMs,
  notifyPulseIntensity,
  notifyPulseWindow,
}) => {

  const item = (id, code) => ({ id, kind: "mail", ...(code ? { code } : {}) });
  const first = item(1);
  const second = item(2);
  const third = item(3);

  assert.deepEqual(
    [NOTIFY_WAVE_MS, NOTIFY_LEAD_MS, NOTIFY_PULSE_MS],
    [1200, 1200, 5000]
  );

  // Wave coalescing is inclusive at the 1200ms boundary and keeps startedAt.
  const started = joinNotifyWave(null, first, 1000);
  assert.equal(started.coalesced, false);
  assert.deepEqual(
    [started.wave.startedAt, started.wave.latestAt, started.wave.latest],
    [1000, 1000, first]
  );
  const boundary = joinNotifyWave(
    started.wave,
    second,
    1000 + NOTIFY_WAVE_MS
  );
  assert.deepEqual(
    [boundary.coalesced, boundary.wave.startedAt, boundary.wave.latestAt, boundary.wave.latest],
    [true, 1000, 2200, second]
  );
  assert.equal(started.wave.latestAt, 1000, "input wave stays immutable");
  const expired = joinNotifyWave(boundary.wave, third, 2200 + NOTIFY_WAVE_MS + 1);
  assert.deepEqual(
    [expired.coalesced, expired.wave.startedAt, expired.wave.latestAt, expired.wave.latest],
    [false, 3401, 3401, third]
  );

  // Priority / open-state decisions from the real notification entry helper.
  const openDecision = decideNotifyReaction({
    open: true,
    activityKind: "notify",
    wave: boundary.wave,
    item: third,
    now: 3400,
  });
  assert.equal(openDecision.mode, "ignore");
  assert.strictEqual(openDecision.wave, boundary.wave);

  for (const activityKind of ["volume", "stock"]) {
    const replaced = decideNotifyReaction({
      open: false,
      activityKind,
      wave: boundary.wave,
      item: third,
      now: 3400,
    });
    assert.equal(replaced.mode, "replace", `${activityKind} has higher priority`);
    assert.strictEqual(replaced.wave, boundary.wave);
    assert.equal(replaced.wave.latestAt, 2200, "replace does not extend the old wave");
  }
  const orphanNotifyCard = decideNotifyReaction({
    open: false,
    activityKind: "notify",
    wave: null,
    item: third,
    now: 3400,
  });
  assert.equal(orphanNotifyCard.mode, "replace");
  assert.equal(orphanNotifyCard.wave, null);

  const visibleNotifyCard = decideNotifyReaction({
    open: false,
    activityKind: "notify",
    wave: boundary.wave,
    item: third,
    now: 999_999,
  });
  assert.equal(visibleNotifyCard.mode, "continue");
  assert.deepEqual(
    [
      visibleNotifyCard.wave.startedAt,
      visibleNotifyCard.wave.latestAt,
      visibleNotifyCard.wave.latest,
    ],
    [1000, 999_999, third]
  );

  const newWave = decideNotifyReaction({
    open: false,
    activityKind: null,
    wave: null,
    item: first,
    now: 100,
  });
  assert.equal(newWave.mode, "start");
  const continuedWave = decideNotifyReaction({
    open: false,
    activityKind: null,
    wave: newWave.wave,
    item: second,
    now: 100 + NOTIFY_WAVE_MS,
  });
  assert.equal(continuedWave.mode, "continue");
  assert.equal(continuedWave.wave.startedAt, 100);
  const nextWave = decideNotifyReaction({
    open: false,
    activityKind: null,
    wave: continuedWave.wave,
    item: third,
    now: continuedWave.wave.latestAt + NOTIFY_WAVE_MS + 1,
  });
  assert.equal(nextWave.mode, "start");
  assert.equal(nextWave.wave.startedAt, 2501);

  // Pulse window: phase starts at first arrival + lead; continuation extends end.
  const initialWindow = notifyPulseWindow(started.wave);
  assert.deepEqual(initialWindow, { startAt: 2200, endAt: 7200 });
  const extendedWave = joinNotifyWave(boundary.wave, third, 2201);
  assert.equal(extendedWave.coalesced, true);
  assert.equal(extendedWave.wave.startedAt, 1000);
  assert.deepEqual(notifyPulseWindow(extendedWave.wave), {
    startAt: 2200,
    endAt: 2201 + NOTIFY_PULSE_MS,
  });
  assert.deepEqual(
    notifyPulseWindow({ startedAt: 1000, latestAt: 1500, latest: first }),
    { startAt: 2200, endAt: 7200 },
    "latest arrival before lead still gets a full pulse window"
  );

  assert.deepEqual(
    [
      notifyActivityMs({ code: " 123456 " }),
      notifyActivityMs({ code: "   " }),
      notifyActivityMs({}),
      notifyActivityMs(null),
    ],
    [NOTIFY_CODE_ACTIVITY_MS, NOTIFY_ACTIVITY_MS, NOTIFY_ACTIVITY_MS, NOTIFY_ACTIVITY_MS]
  );

  // Intensity envelope boundaries, phase continuity and extension tail.
  for (const total of [0, -10, NaN]) {
    assert.equal(notifyPulseIntensity(100, total), 0);
  }
  assert.equal(notifyPulseIntensity(0, 5000), 0);
  assert.equal(notifyPulseIntensity(5000, 5000), 0);
  assert.equal(notifyPulseIntensity(6000, 5000), 0);
  let peak = 0;
  for (let elapsed = 0; elapsed <= 7200; elapsed += 90) {
    const value = notifyPulseIntensity(elapsed, 7200);
    assert.ok(value >= 0 && value <= 1, `intensity bounded at ${elapsed}`);
    peak = Math.max(peak, value);
  }
  assert.ok(peak > 0.9, "pulse reaches its visible peak");
  assert.equal(
    notifyPulseIntensity(1000, 5000),
    notifyPulseIntensity(1000, 7200),
    "each continuation keeps the elapsed phase/early intensity continuous"
  );
  assert.ok(
    notifyPulseIntensity(4500, 7200) > notifyPulseIntensity(4500, 5000),
    "continuation extends the tail instead of replaying the pulse"
  );

  console.log(
    "Notify desktop regression passed: wave boundary, priority replacement, continuation window and pulse envelope."
  );
});
