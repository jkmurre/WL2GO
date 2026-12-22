import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { AIR_BLOCK } from "./airChannel.ts";
import { AirLink, wavHeader } from "./airLink.ts";

const BLOCK_BYTES = AIR_BLOCK * 2;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "air-"));
  cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

async function link(opts: Partial<Parameters<typeof AirLink.start>[0]> = {}): Promise<AirLink> {
  const l = await AirLink.start({ dir: path.join(tempDir(), "s"), stations: ["a", "b"], ...opts });
  cleanups.push(() => l.stop());
  return l;
}

/**
 * A stand-in for `xara --audio sock`: answers every capture block with one
 * playback block from `transmit`, and records what it heard.
 */
function fakeModem(socketPath: string, transmit: (block: number) => number) {
  const heard: number[] = [];
  let pending = Buffer.alloc(0);
  let n = 0;
  const sock = net.connect(socketPath);
  sock.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= BLOCK_BYTES) {
      for (let i = 0; i < AIR_BLOCK; i++) heard.push(pending.readInt16LE(i * 2));
      pending = pending.subarray(BLOCK_BYTES);
      const out = Buffer.alloc(BLOCK_BYTES);
      const v = transmit(n++);
      for (let i = 0; i < AIR_BLOCK; i++) out.writeInt16LE(v, i * 2);
      sock.write(out);
    }
  });
  cleanups.push(() => void sock.destroy());
  return { heard, blocks: () => n, sock };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("AirLink", () => {
  it("keeps its sockets private to this user", async () => {
    const l = await link();
    assert.equal(fs.statSync(path.dirname(l.socketPath("a"))).mode & 0o777, 0o700);
    assert.equal(fs.statSync(l.socketPath("a")).mode & 0o777, 0o600);
  });

  it("carries each modem's transmission to the other", async () => {
    const l = await link();
    const a = fakeModem(l.socketPath("a"), () => 1234);
    const b = fakeModem(l.socketPath("b"), () => 0);
    await l.waitForStations(2000);
    await sleep(200);
    assert.ok(b.heard.includes(1234), "B should hear A");
    assert.ok(a.heard.every((v) => v === 0), "A should hear only silence (B is silent, A never hears itself)");
  });

  it("clocks at 48 kHz", async () => {
    const l = await link();
    const a = fakeModem(l.socketPath("a"), () => 0);
    fakeModem(l.socketPath("b"), () => 0);
    await l.waitForStations(2000);
    const start = a.blocks();
    const t = process.hrtime.bigint();
    await sleep(1000);
    const secs = Number(process.hrtime.bigint() - t) / 1e9;
    const rate = ((a.blocks() - start) * AIR_BLOCK) / secs;
    assert.ok(Math.abs(rate - 48_000) < 48_000 * 0.05, `clocked at ${Math.round(rate)} Hz`);
  });

  it("plays an injected burst into one station", async () => {
    const l = await link();
    const a = fakeModem(l.socketPath("a"), () => 0);
    const b = fakeModem(l.socketPath("b"), () => 0);
    await l.waitForStations(2000);
    l.inject("a", new Int16Array(AIR_BLOCK * 3).fill(500));
    await sleep(150);
    assert.equal(a.heard.filter((v) => v === 500).length, AIR_BLOCK * 3);
    assert.ok(b.heard.every((v) => v === 0));
  });

  it("names the modem that never connected", async () => {
    const l = await link();
    fakeModem(l.socketPath("a"), () => 0);
    await assert.rejects(l.waitForStations(200), /never connected to the AirLink: b$/);
  });

  it("records what each station hears to a valid WAV", async () => {
    const tap = tempDir();
    const l = await link({ tapDir: tap });
    fakeModem(l.socketPath("a"), () => 77);
    fakeModem(l.socketPath("b"), () => 0);
    await l.waitForStations(2000);
    await sleep(200);
    await l.stop();
    const wav = fs.readFileSync(path.join(tap, "b-rx.wav"));
    const dataBytes = wav.readUInt32LE(40);
    assert.equal(wav.length, 44 + dataBytes);
    assert.deepEqual(wav.subarray(0, 44), wavHeader(dataBytes));
    assert.ok(dataBytes > 0 && dataBytes % BLOCK_BYTES === 0);
  });

  it("removes its sockets on stop and rejects bad configuration", async () => {
    const l = await link();
    const p = l.socketPath("a");
    await l.stop();
    assert.equal(fs.existsSync(p), false);
    const dir = tempDir();
    await assert.rejects(AirLink.start({ dir, stations: [] }));
    await assert.rejects(AirLink.start({ dir, stations: ["a", "a"] }));
    await assert.rejects(AirLink.start({ dir, stations: ["../x"] }));
    await assert.rejects(AirLink.start({ dir: path.join(dir, "x".repeat(120)), stations: ["a"] }), /too long/);
  });
});
