import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { XaraActivityTracker } from "./xaraActivity.ts";
import type { XaraStatus } from "./xaraTelemetry.ts";
import type { ModemActivity } from "../../shared/ipcContract.ts";

function status(over: Partial<XaraStatus> = {}): XaraStatus {
  const silent = { rms: -120, peak: -120, clip: 0 };
  return { rx: silent, tx: silent, ptt: false, busy: false, tuning: false, drive: -5, state: "Listen", sn: null, ...over };
}

function tracker() {
  const changes: ModemActivity[] = [];
  const events: string[] = [];
  const t = new XaraActivityTracker({
    onChange: (a) => changes.push(a),
    onPtt: (on) => events.push(`ptt:${on}`),
    onSignOff: () => events.push("sign-off"),
    onIdStart: () => events.push("id"),
  });
  return { t, changes, events, last: () => changes.at(-1) };
}

describe("XaraActivityTracker", () => {
  it("lights TX from the PTT level, and reports each edge once", () => {
    const { t, events, last } = tracker();
    t.onStatus(status({ ptt: true }));
    t.onStatus(status({ ptt: true }));
    assert.equal(last()?.transmitting, true);
    t.onStatus(status({ ptt: false }));
    assert.equal(last()?.transmitting, false);
    assert.deepEqual(events, ["ptt:true", "ptt:false"]);
  });

  it("shows receiving when a signal arrives, but not for our own tune tone", () => {
    const own = tracker();
    own.t.onStatus(status({ ptt: true, busy: true }));
    assert.equal(own.last()?.rx, "idle");

    const { t, last } = tracker();
    t.onStatus(status({ busy: true }));
    assert.equal(last()?.rx, "receiving");
  });

  it("judges HF data frames: all decoded is good, any failure is bad", () => {
    const { t, last } = tracker();
    t.onTrace("rx L3 [++z] end 12.500 Receiving");
    assert.equal(last()?.rx, "good");
    t.onTrace("rx L3 [+-+] end 14.100 Receiving");
    assert.equal(last()?.rx, "bad");
  });

  it("judges VARA FM data and control frames the same way", () => {
    const { t, last } = tracker();
    t.onTrace("rx rec2 [+-] end 3.000 Receiving");
    assert.equal(last()?.rx, "bad");
    t.onTrace("rx c5 hits 9 lead 2 end 3.400 Calling");
    assert.equal(last()?.rx, "good");
  });

  it("counts an HF control frame and a broadcast as good, and ignores other traces", () => {
    const { t, last, changes } = tracker();
    t.onTrace("expect [] x1");
    t.onTrace("tx c5 f0 Calling");
    assert.equal(changes.length, 0);
    t.onTrace("rx c12 f1 hits 30 sn 8.0 end 2.000 Calling");
    assert.equal(last()?.rx, "good");
  });

  it("goes back to receiving when the next signal arrives", () => {
    const { t, last } = tracker();
    t.onTrace("rx L3 [++] end 1.000 Receiving");
    t.onStatus(status({ busy: false }));
    t.onStatus(status({ busy: true }));
    assert.equal(last()?.rx, "receiving");
  });

  it("raises the sign-off and ID stages", () => {
    const { t, events } = tracker();
    t.onStatus(status({ state: "Receiving" }));
    t.onStatus(status({ state: "Qrt" }));
    t.onStatus(status({ state: "Closing" }));
    t.onTrace("tx cw Closing");
    assert.deepEqual(events, ["sign-off", "id"]);
  });

  it("resets to idle and silent", () => {
    const { t, last } = tracker();
    t.onStatus(status({ ptt: true }));
    t.onTrace("rx L1 [+] end 1 Receiving");
    t.reset();
    assert.deepEqual(last(), { transmitting: false, rx: "idle" });
  });
});
