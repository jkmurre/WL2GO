/**
 * The simulated radio channel between soft-modems that WL2GO joins itself (see
 * airLink.ts). Pure and synchronous: given what each station transmitted in
 * one block, it returns what each station hears in that block.
 *
 * Each station hears the sum of every OTHER station's transmission (a
 * half-duplex shared channel, so collisions are audible, as on air), scaled by
 * `gain`, delayed by `delaySamples`, plus white Gaussian noise and any burst
 * injected for that station. A station never hears itself.
 *
 * Samples are signed 16-bit mono, the soft-modems' wire format.
 */

export const AIR_RATE = 48_000;
/** 10 ms at 48 kHz: the block xara's sock backend exchanges per clock tick. */
export const AIR_BLOCK = 480;

export interface AirChannelOptions {
  stations: number;
  /** Linear gain applied to every transmission on its way to the others. Default 1. */
  gain?: number;
  /**
   * White Gaussian noise RMS in dB relative to full scale, or null for a
   * noiseless channel (the default). A full-scale sine sits at -3 dBFS RMS, so
   * SNR = (signal dBFS) - (noise dBFS).
   */
  noiseDbfs?: number | null;
  /** One-way propagation delay, in samples. Default 0. */
  delaySamples?: number;
  /** Seed for the noise generator, so a run is reproducible. */
  seed?: number;
}

/** xorshift64*: small, fast and reproducible; quality is ample for channel noise. */
class Rng {
  private state: bigint;
  constructor(seed: number) {
    this.state = BigInt.asUintN(64, BigInt(seed) * 0x9e3779b97f4a7c15n + 1n);
  }
  /** Uniform in (0, 1). */
  next(): number {
    let x = this.state;
    x ^= x >> 12n;
    x ^= BigInt.asUintN(64, x << 25n);
    x ^= x >> 27n;
    this.state = x;
    const out = BigInt.asUintN(64, x * 0x2545f4914f6cdd1dn) >> 11n;
    return (Number(out) + 0.5) / 2 ** 53;
  }
  gauss(): number {
    return Math.sqrt(-2 * Math.log(this.next())) * Math.cos(2 * Math.PI * this.next());
  }
}

export function dbfsToRms(dbfs: number): number {
  return 32768 * 10 ** (dbfs / 20);
}

function clamp16(v: number): number {
  const r = Math.round(v);
  return r > 32767 ? 32767 : r < -32768 ? -32768 : r;
}

export class AirChannel {
  readonly stations: number;
  private readonly gain: number;
  private readonly noiseRms: number;
  private readonly rng: Rng;
  /** Per transmitting station: samples still in flight, oldest first. */
  private readonly inFlight: number[][];
  /** Per receiving station: injected samples not yet heard. */
  private readonly injected: number[][];

  constructor(opts: AirChannelOptions) {
    if (!Number.isInteger(opts.stations) || opts.stations < 1) throw new Error("AirChannel needs at least one station");
    const delay = opts.delaySamples ?? 0;
    if (!Number.isInteger(delay) || delay < 0) throw new Error("delaySamples must be a non-negative integer");
    this.stations = opts.stations;
    this.gain = opts.gain ?? 1;
    this.noiseRms = opts.noiseDbfs == null ? 0 : dbfsToRms(opts.noiseDbfs);
    this.rng = new Rng(opts.seed ?? 1);
    this.inFlight = Array.from({ length: this.stations }, () => new Array<number>(delay).fill(0));
    this.injected = Array.from({ length: this.stations }, () => []);
  }

  /** Queues samples for `station` to hear, mixed over whatever else is on the channel. */
  inject(station: number, samples: ArrayLike<number>): void {
    this.check(station);
    const q = this.injected[station]!;
    for (let i = 0; i < samples.length; i++) q.push(samples[i]!);
  }

  /** True while an injected burst is still being played into some station. */
  get injecting(): boolean {
    return this.injected.some((q) => q.length > 0);
  }

  /**
   * One clock tick. `tx[i]` is what station i transmitted (silence is all
   * zeros); every block must be the same length. Returns what each station hears.
   */
  step(tx: readonly Int16Array[]): Int16Array[] {
    if (tx.length !== this.stations) throw new Error(`expected ${this.stations} blocks, got ${tx.length}`);
    const n = tx[0]!.length;
    if (tx.some((b) => b.length !== n)) throw new Error("every block must be the same length");

    // Advance each transmitter's delay line by one block.
    const arriving = tx.map((block, i) => {
      const line = this.inFlight[i]!;
      for (let k = 0; k < n; k++) line.push(block[k]!);
      return line.splice(0, n);
    });

    return Array.from({ length: this.stations }, (_, rx) => {
      const out = new Int16Array(n);
      const inj = this.injected[rx]!.splice(0, n);
      for (let k = 0; k < n; k++) {
        let v = inj[k] ?? 0;
        for (let t = 0; t < this.stations; t++) if (t !== rx) v += arriving[t]![k]! * this.gain;
        if (this.noiseRms > 0) v += this.rng.gauss() * this.noiseRms;
        out[k] = clamp16(v);
      }
      return out;
    });
  }

  private check(station: number): void {
    if (!Number.isInteger(station) || station < 0 || station >= this.stations) {
      throw new Error(`no station ${station}`);
    }
  }
}

/** A sine burst at `hz`, `ms` long, at `dbfs` peak, with 5 ms raised-cosine edges so it does not click. */
export function toneBurst(hz: number, ms: number, dbfs = -6): Int16Array {
  const n = Math.round((AIR_RATE * ms) / 1000);
  const edge = Math.min(Math.round(AIR_RATE * 0.005), Math.floor(n / 2));
  const peak = 32767 * 10 ** (dbfs / 20);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const ramp = i < edge ? i / edge : i >= n - edge ? (n - 1 - i) / edge : 1;
    const w = 0.5 - 0.5 * Math.cos(Math.PI * ramp);
    out[i] = clamp16(peak * w * Math.sin((2 * Math.PI * hz * i) / AIR_RATE));
  }
  return out;
}
