/**
 * WL2GO's own audio router between soft-modems: no sound card, no virtual
 * audio driver, nothing for the operator to install.
 *
 * Each station is a soft-modem started with `--audio sock` (vendor/xara
 * patch 0001). It connects to a Unix-domain socket this class owns and
 * exchanges raw s16le mono at 48 kHz. AirLink is the sample clock: every
 * 10 ms block it sends a station what it hears (from airChannel.ts), and the
 * station answers with one block of what it transmitted.
 *
 * The sockets live in a 0700 directory with 0600 socket files, so nothing
 * else on the machine, and nothing on the network, can reach them.
 *
 * Timing: ticks are scheduled from a monotonic clock with catch-up (each tick
 * sends however many blocks are due since start), so timer jitter never
 * accumulates as drift. A station's reply to block k normally arrives well
 * before block k+1 is due; a late reply is heard as silence that tick.
 */

import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { AIR_BLOCK, AIR_RATE, AirChannel, type AirChannelOptions } from "./airChannel.ts";

const BLOCK_BYTES = AIR_BLOCK * 2;
/** macOS sockaddr_un.sun_path is 104 bytes including the terminator. */
const MAX_SOCKET_PATH = 103;
const TICK_MS = 2;
/** Further behind than this (a debugger pause, a suspended laptop) and the clock resyncs instead of flooding. */
const MAX_CATCH_UP_BLOCKS = 50;
/** Replies queued beyond this are stale and dropped, so a late burst cannot add latency forever. */
const MAX_TX_QUEUE = 3;

export interface AirLinkOptions {
  /** Directory for the sockets; created 0700 if missing. Keep it short (socket paths are limited to 103 bytes). */
  dir: string;
  /** Station names, in channel order. Station `name` connects to `${dir}/${name}.sock`. */
  stations: readonly string[];
  channel?: Omit<AirChannelOptions, "stations">;
  /** If set, what each station hears is recorded to `${tapDir}/${name}-rx.wav` while it is connected. */
  tapDir?: string | null;
}

export interface AirLinkStats {
  /** Blocks clocked since start. */
  ticks: number;
  /** Per station: ticks its reply was late (heard as silence), and stale replies dropped. */
  late: Record<string, number>;
  dropped: Record<string, number>;
  /** Times the clock fell too far behind and resynced. */
  resyncs: number;
}

interface Station {
  name: string;
  socketPath: string;
  server: net.Server;
  conn: net.Socket | null;
  pending: Buffer;
  tx: Int16Array[];
  replied: boolean;
  tap: WavTap | null;
}

export class AirLink {
  private readonly stations: Station[];
  private readonly channel: AirChannel;
  private readonly tapDir: string | null;
  private readonly silence = new Int16Array(AIR_BLOCK);
  private readonly waiters = new Set<() => void>();
  private timer: NodeJS.Timeout | null = null;
  private t0 = process.hrtime.bigint();
  private sent = 0;
  private resyncs = 0;
  private readonly late: Record<string, number> = {};
  private readonly dropped: Record<string, number> = {};
  private stopped = false;

  private constructor(stations: Station[], channel: AirChannel, tapDir: string | null) {
    this.stations = stations;
    this.channel = channel;
    this.tapDir = tapDir;
    for (const s of stations) {
      this.late[s.name] = 0;
      this.dropped[s.name] = 0;
    }
  }

  static async start(opts: AirLinkOptions): Promise<AirLink> {
    if (opts.stations.length === 0) throw new Error("AirLink needs at least one station");
    if (new Set(opts.stations).size !== opts.stations.length) throw new Error("station names must be unique");
    fs.mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(opts.dir, 0o700);
    if (opts.tapDir) fs.mkdirSync(opts.tapDir, { recursive: true });

    const stations: Station[] = opts.stations.map((name) => {
      if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`bad station name ${JSON.stringify(name)}`);
      const socketPath = path.join(opts.dir, `${name}.sock`);
      if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) {
        throw new Error(`socket path too long for a Unix socket (${socketPath})`);
      }
      fs.rmSync(socketPath, { force: true });
      return { name, socketPath, server: net.createServer(), conn: null, pending: Buffer.alloc(0), tx: [], replied: false, tap: null };
    });

    const link = new AirLink(stations, new AirChannel({ ...opts.channel, stations: stations.length }), opts.tapDir ?? null);
    try {
      await Promise.all(stations.map((s) => link.listen(s)));
    } catch (err) {
      await link.stop();
      throw err;
    }
    link.startClock();
    return link;
  }

  socketPath(name: string): string {
    return this.station(name).socketPath;
  }

  isConnected(name: string): boolean {
    return this.station(name).conn !== null;
  }

  /** Resolves once every station has connected, or rejects after `timeoutMs`. */
  waitForStations(timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (this.stations.every((s) => s.conn)) {
          clearTimeout(timer);
          this.waiters.delete(check);
          resolve();
        }
      };
      const timer = setTimeout(() => {
        this.waiters.delete(check);
        const missing = this.stations.filter((s) => !s.conn).map((s) => s.name);
        reject(new Error(`modem(s) never connected to the AirLink: ${missing.join(", ")}`));
      }, timeoutMs);
      this.waiters.add(check);
      check();
    });
  }

  /** Plays `samples` into what station `name` hears, mixed over the channel. */
  inject(name: string, samples: ArrayLike<number>): void {
    this.channel.inject(this.stations.indexOf(this.station(name)), samples);
  }

  get stats(): AirLinkStats {
    return { ticks: this.sent / AIR_BLOCK, late: { ...this.late }, dropped: { ...this.dropped }, resyncs: this.resyncs };
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await Promise.all(
      this.stations.map(
        (s) =>
          new Promise<void>((resolve) => {
            s.conn?.destroy();
            s.conn = null;
            s.tap?.close();
            s.tap = null;
            if (!s.server.listening) return resolve();
            s.server.close(() => resolve());
          }),
      ),
    );
    for (const s of this.stations) fs.rmSync(s.socketPath, { force: true });
  }

  private station(name: string): Station {
    const s = this.stations.find((x) => x.name === name);
    if (!s) throw new Error(`no station ${JSON.stringify(name)}`);
    return s;
  }

  private listen(s: Station): Promise<void> {
    s.server.on("connection", (conn) => {
      // One modem per socket: a reconnect (modem restart) replaces the old link.
      s.conn?.destroy();
      s.conn = conn;
      s.pending = Buffer.alloc(0);
      s.tx = [];
      s.replied = false;
      if (this.tapDir && !s.tap) s.tap = new WavTap(path.join(this.tapDir, `${s.name}-rx.wav`));
      conn.on("data", (chunk: Buffer) => this.receive(s, conn, chunk));
      const gone = () => {
        if (s.conn === conn) s.conn = null;
      };
      conn.on("close", gone);
      conn.on("error", gone);
      for (const w of [...this.waiters]) w();
    });
    return new Promise((resolve, reject) => {
      s.server.once("error", reject);
      s.server.listen(s.socketPath, () => {
        s.server.off("error", reject);
        fs.chmodSync(s.socketPath, 0o600);
        resolve();
      });
    });
  }

  private receive(s: Station, conn: net.Socket, chunk: Buffer): void {
    if (s.conn !== conn) return;
    s.pending = s.pending.length ? Buffer.concat([s.pending, chunk]) : chunk;
    let off = 0;
    while (s.pending.length - off >= BLOCK_BYTES) {
      const block = new Int16Array(AIR_BLOCK);
      for (let i = 0; i < AIR_BLOCK; i++) block[i] = s.pending.readInt16LE(off + i * 2);
      off += BLOCK_BYTES;
      s.tx.push(block);
      s.replied = true;
      if (s.tx.length > MAX_TX_QUEUE) {
        s.tx.shift();
        this.dropped[s.name]!++;
      }
    }
    s.pending = s.pending.subarray(off);
  }

  private startClock(): void {
    this.t0 = process.hrtime.bigint();
    this.sent = 0;
    const tick = () => {
      if (this.stopped) return;
      const elapsedNs = process.hrtime.bigint() - this.t0;
      const due = Number((elapsedNs * BigInt(AIR_RATE)) / 1_000_000_000n);
      let blocks = Math.floor((due - this.sent) / AIR_BLOCK);
      if (blocks > MAX_CATCH_UP_BLOCKS) {
        // Resync: pretend the missed time never happened rather than flooding the modems.
        this.resyncs++;
        this.sent = due - (due % AIR_BLOCK);
        blocks = 1;
      }
      for (let b = 0; b < blocks; b++) this.clockOneBlock();
      this.timer = setTimeout(tick, TICK_MS);
    };
    this.timer = setTimeout(tick, TICK_MS);
  }

  private clockOneBlock(): void {
    const tx = this.stations.map((s) => {
      if (!s.conn) return this.silence;
      const block = s.tx.shift();
      if (block) return block;
      if (s.replied) this.late[s.name]!++;
      return this.silence;
    });
    const rx = this.channel.step(tx);
    this.stations.forEach((s, i) => {
      if (!s.conn) return;
      const block = rx[i]!;
      const buf = Buffer.allocUnsafe(BLOCK_BYTES);
      for (let k = 0; k < AIR_BLOCK; k++) buf.writeInt16LE(block[k]!, k * 2);
      s.conn.write(buf);
      s.tap?.write(buf);
    });
    this.sent += AIR_BLOCK;
  }
}

/** A 16-bit mono 48 kHz WAV written as it goes; the header sizes are filled in on close. */
class WavTap {
  private fd: number;
  private bytes = 0;

  constructor(file: string) {
    this.fd = fs.openSync(file, "w", 0o600);
    fs.writeSync(this.fd, wavHeader(0));
  }

  write(pcm: Buffer): void {
    if (this.fd < 0) return;
    fs.writeSync(this.fd, pcm);
    this.bytes += pcm.length;
  }

  close(): void {
    if (this.fd < 0) return;
    fs.writeSync(this.fd, wavHeader(this.bytes), 0, 44, 0);
    fs.closeSync(this.fd);
    this.fd = -1;
  }
}

export function wavHeader(dataBytes: number): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write("WAVE", 8, "ascii");
  h.write("fmt ", 12, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(AIR_RATE, 24);
  h.writeUInt32LE(AIR_RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(dataBytes, 40);
  return h;
}
