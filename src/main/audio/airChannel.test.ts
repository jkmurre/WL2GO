import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AIR_BLOCK, AirChannel, dbfsToRms, toneBurst } from "./airChannel.ts";

const block = (fill: (i: number) => number, n = AIR_BLOCK) => Int16Array.from({ length: n }, (_, i) => fill(i));
const silence = (n = AIR_BLOCK) => new Int16Array(n);
const rms = (x: Int16Array) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);

describe("AirChannel", () => {
  it("is silent when nobody transmits", () => {
    const ch = new AirChannel({ stations: 2 });
    for (const out of ch.step([silence(), silence()])) assert.ok(out.every((v) => v === 0));
  });

  it("delivers each station's transmission to the other, never back to itself", () => {
    const ch = new AirChannel({ stations: 2 });
    const a = block((i) => i);
    const [heardByA, heardByB] = ch.step([a, silence()]);
    assert.deepEqual(heardByB, a);
    assert.ok(heardByA!.every((v) => v === 0));
  });

  it("mixes simultaneous transmissions, so collisions are audible", () => {
    const ch = new AirChannel({ stations: 3 });
    const [, , heardByC] = ch.step([block(() => 100), block(() => 23), silence()]);
    assert.ok(heardByC!.every((v) => v === 123));
  });

  it("applies gain and clips at full scale instead of wrapping", () => {
    const ch = new AirChannel({ stations: 2, gain: 0.5 });
    assert.ok(ch.step([block(() => 1000), silence()])[1]!.every((v) => v === 500));
    const loud = new AirChannel({ stations: 3, gain: 1 });
    assert.ok(loud.step([block(() => 30000), block(() => 30000), silence()])[2]!.every((v) => v === 32767));
  });

  it("delays by a fixed number of samples across block boundaries", () => {
    const ch = new AirChannel({ stations: 2, delaySamples: 100 });
    const a = block((i) => i + 1);
    const first = ch.step([a, silence()])[1]!;
    assert.ok(first.subarray(0, 100).every((v) => v === 0));
    assert.deepEqual(Array.from(first.subarray(100)), Array.from(a.subarray(0, AIR_BLOCK - 100)));
    const second = ch.step([silence(), silence()])[1]!;
    assert.deepEqual(Array.from(second.subarray(0, 100)), Array.from(a.subarray(AIR_BLOCK - 100)));
  });

  it("adds noise at the requested level, reproducibly", () => {
    const run = () => {
      const ch = new AirChannel({ stations: 2, noiseDbfs: -30, seed: 7 });
      const heard: number[] = [];
      for (let k = 0; k < 50; k++) heard.push(...ch.step([silence(), silence()])[1]!);
      return Int16Array.from(heard);
    };
    const a = run();
    assert.deepEqual(a, run());
    const want = dbfsToRms(-30);
    assert.ok(Math.abs(rms(a) - want) / want < 0.05, `rms ${rms(a)} vs ${want}`);
  });

  it("plays an injected burst into one station only, then stops", () => {
    const ch = new AirChannel({ stations: 2 });
    ch.inject(0, block(() => 7, AIR_BLOCK + 10));
    assert.equal(ch.injecting, true);
    const [a1, b1] = ch.step([silence(), silence()]);
    assert.ok(a1!.every((v) => v === 7));
    assert.ok(b1!.every((v) => v === 0));
    const [a2] = ch.step([silence(), silence()]);
    assert.ok(a2!.subarray(0, 10).every((v) => v === 7));
    assert.ok(a2!.subarray(10).every((v) => v === 0));
    assert.equal(ch.injecting, false);
  });

  it("rejects malformed input", () => {
    assert.throws(() => new AirChannel({ stations: 0 }));
    assert.throws(() => new AirChannel({ stations: 2, delaySamples: -1 }));
    const ch = new AirChannel({ stations: 2 });
    assert.throws(() => ch.step([silence()]));
    assert.throws(() => ch.step([silence(10), silence(20)]));
    assert.throws(() => ch.inject(2, [1]));
  });
});

describe("toneBurst", () => {
  it("has the requested length and peak, with quiet edges", () => {
    const t = toneBurst(1500, 100, -6);
    assert.equal(t.length, 4800);
    const peak = Math.max(...Array.from(t, Math.abs));
    assert.ok(Math.abs(peak - 32767 * 10 ** (-6 / 20)) < 50, `peak ${peak}`);
    assert.ok(Math.abs(t[0]!) < 5 && Math.abs(t[t.length - 1]!) < 5);
  });
});
