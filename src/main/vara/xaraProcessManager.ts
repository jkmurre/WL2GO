import { execFile, spawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import type { Writable } from "node:stream";
import { LOOPBACK_HOST } from "../util/loopback.ts";
import type { ArdopProcessState, BinaryInfo, SubprocessState } from "../../shared/ipcContract.ts";
import { inspectBinary } from "../util/binaryInfo.ts";
import { resolveBinaryPath } from "../pat/patProcessManager.ts";
import { isPortFree, waitForTcpPort } from "../util/tcpProbe.ts";
import {
  driveLevelToVaraDb,
  icomCivAddressFromPtt,
  VARA_COMMAND_PORT,
  VARA_UI_PORT,
  type PttConfig,
  type VaraFmWidth,
  type VaraHfBandwidth,
} from "../../shared/configSchema.ts";
import { parseXaraDeviceList, type XaraDeviceList } from "./xaraDevices.ts";
import { XaraTelemetryClient, type XaraStatus } from "./xaraTelemetry.ts";

/**
 * XARA, the VARA HF and VARA FM modem (vendor/xara). The counterpart of
 * ArdopProcessManager and deliberately the same shape: built once at launch,
 * configured and started per session, always stopped afterwards, because it
 * too takes the sound card exclusively.
 *
 * It presents VARA's own TCP interface -- command port 8300, data port 8301 --
 * so Pat drives it with its stock `varahf` or `varafm` transport.
 *
 * It also serves a READ-ONLY telemetry stream on a third port (--ui-port,
 * never --ui-control), which this manager follows for as long as XARA runs:
 * the status lights, the clear-channel check and the tuning meter all read
 * it, because the command port is Pat's alone. See xaraTelemetry.ts.
 */

/** The serial rates XARA's built-in CAT accepts (crates/xara/src/serial.rs BAUDS). */
export const XARA_CAT_BAUDS: readonly number[] = [1200, 4800, 9600, 19200, 38400, 57600, 115200];

export interface XaraRuntimeConfig {
  callsign: string;
  /** VARA HF's bandwidth. Ignored when fmWidth is set. */
  bandwidth: VaraHfBandwidth;
  /** Set for VARA FM: runs `--fm narrow|wide` instead of `--hf`. */
  fmWidth?: VaraFmWidth | null;
  /** CoreAudio device UID (see xaraDevices.ts), or "default" for capture. */
  captureDevice: string;
  playbackDevice: string;
  ptt: PttConfig;
  /** WL2GO's rigctld, "host:port", for keying through rig control. */
  rigctldAddr?: string | null;
  driveLevel: number;
  /** Records RX, TX and PTT to a WAV in this directory. */
  recordDir?: string | null;
}

export interface XaraProcessOptions {
  resourcesBinDir: string;
  /** Command port; data is always one higher. Default VARA_COMMAND_PORT. */
  commandPort?: number;
  /** The read-only telemetry port. Default VARA_UI_PORT. */
  uiPort?: number;
  createLogStream?: () => Writable;
  onStateChange?: (state: ArdopProcessState) => void;
  onOutput?: (chunk: string) => void;
  /** Test seam for the timestamp in a recording's file name. */
  now?: () => Date;
}

/**
 * --ptt for a profile's keying.
 *
 *   none     vox            the interface keys on audio
 *   rts      rts:PORT       XARA asserts RTS (baud does not matter for RTS)
 *   rigctld  rigctld:ADDR   XARA keys through WL2GO's rigctld itself. Unlike
 *                           ARDOP, Pat is NOT asked to key (varahf.ptt_ctrl is
 *                           written false), so exactly one thing keys.
 *   cat      cat:icom:PORT:BAUD:ADDR, read back out of the Icom preset pair;
 *                           validateProfile refuses any other hex for VARA.
 *
 * Throws rather than falling back: a transmitter control must not be guessed.
 */
export function xaraPttArgs(ptt: PttConfig, rigctldAddr: string | null | undefined): string[] {
  switch (ptt.method) {
    case "none":
      return ["--ptt", "vox"];
    case "rts":
      if (!ptt.port) throw new Error("PTT by serial RTS needs a serial port.");
      return ["--ptt", `rts:${ptt.port}`];
    case "rigctld":
      if (!rigctldAddr) {
        throw new Error("This profile keys through rig control, but rig control is not running.");
      }
      return ["--ptt", `rigctld:${rigctldAddr}`];
    case "cat": {
      if (!ptt.port) throw new Error("PTT by CAT command needs a serial port.");
      const addr = icomCivAddressFromPtt(ptt.keyHex, ptt.unkeyHex);
      if (addr === null) {
        throw new Error("VARA can key by CAT command only with the Icom CI-V preset.");
      }
      if (!XARA_CAT_BAUDS.includes(ptt.baud)) {
        throw new Error(`VARA's CAT keying cannot use ${ptt.baud} baud. Use one of ${XARA_CAT_BAUDS.join(", ")}.`);
      }
      const hex = addr.toString(16).toUpperCase().padStart(2, "0");
      return ["--ptt", `cat:icom:${ptt.port}:${ptt.baud}:${hex}`];
    }
  }
}

/** What a telemetry subscriber hears. Every field optional. */
export interface XaraTelemetryListener {
  onStatus?: (status: XaraStatus) => void;
  onTrace?: (text: string) => void;
  /** The stream was refused or failed; the subscriber should stop relying on it. */
  onUnavailable?: (reason: string) => void;
}

export class XaraProcessManager {
  private readonly opts: XaraProcessOptions;
  private telemetry: XaraTelemetryClient | null = null;
  private telemetryRefusal: string | null = null;
  private readonly listeners = new Set<XaraTelemetryListener>();
  private proc: ChildProcess | null = null;
  private logStream: Writable | null = null;
  private state: SubprocessState = "idle";
  private lastError: string | null = null;
  private binary: BinaryInfo | null = null;
  private exitInfo: string | null = null;
  private runtime: XaraRuntimeConfig | null = null;

  constructor(opts: XaraProcessOptions) {
    this.opts = opts;
  }

  get commandPort(): number {
    return this.opts.commandPort ?? VARA_COMMAND_PORT;
  }

  get uiPort(): number {
    return this.opts.uiPort ?? VARA_UI_PORT;
  }

  /**
   * Follows the telemetry stream. Returns the unsubscribe. Subscribing before
   * start() is fine and normal: the listener hears the modem from its first
   * status onwards, and keeps hearing it across restarts.
   */
  subscribe(listener: XaraTelemetryListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The latest status, or null while none has arrived (or the modem is down). */
  latestStatus(): XaraStatus | null {
    return this.telemetry?.status ?? null;
  }

  /** Why telemetry is off for this run, or null when it is fine. */
  telemetryUnavailable(): string | null {
    return this.telemetryRefusal;
  }

  get binaryPath(): string {
    return resolveBinaryPath(this.opts.resourcesBinDir, "xara");
  }

  /**
   * Sets what the next spawn uses. REPLACES, never merges, for the reason
   * ArdopProcessManager.configure gives: one profile's keying must never
   * survive into another's session.
   */
  configure(config: XaraRuntimeConfig): void {
    if (this.proc) throw new Error("The modem is already running; stop it before changing its configuration.");
    this.runtime = { ...config };
  }

  getState(): ArdopProcessState {
    return {
      state: this.state,
      pid: this.proc?.pid ?? null,
      binaryPath: this.binaryPath,
      binary: this.binary,
      hostPort: this.commandPort,
      lastError: this.lastError,
    };
  }

  private setState(state: SubprocessState, error: string | null = null): void {
    this.state = state;
    this.lastError = error;
    this.opts.onStateChange?.(this.getState());
  }

  isRunning(): boolean {
    return this.proc !== null;
  }

  async inspect(): Promise<BinaryInfo> {
    this.binary = await inspectBinary(this.binaryPath);
    return this.binary;
  }

  /** The command line XARA is spawned with. Exposed so the tests can assert it. */
  buildArgs(): string[] {
    const rt = this.runtime;
    if (!rt) throw new Error("The VARA modem has not been configured for a session.");
    const args = [
      // Never read ~/.config/xara/xara.conf. A file left there by someone
      // trying XARA by hand could otherwise add options to every session --
      // a different PTT, a web UI with transmit control -- that nothing in
      // WL2GO shows. Its saved web-UI settings stay off for the same reason:
      // they load only from --state-dir or $STATE_DIRECTORY, and the spawn
      // passes neither.
      "--config",
      "/dev/null",
      "--call",
      rt.callsign,
      ...(rt.fmWidth ? ["--fm", rt.fmWidth] : ["--hf", String(rt.bandwidth)]),
      "--audio",
      "coreaudio",
      "--capture",
      rt.captureDevice,
      "--playback",
      rt.playbackDevice,
      // Loopback only: the command port can key the transmitter.
      "--addr",
      LOOPBACK_HOST,
      "--port",
      String(this.commandPort),
      "--kiss-port",
      "off",
      // Telemetry, read-only. --ui-control is NEVER passed: without it XARA
      // issues no token and refuses every control, so this port cannot key
      // the radio or change a setting. Loopback, like the command port.
      "--ui-port",
      String(this.uiPort),
      "--ui-addr",
      LOOPBACK_HOST,
      // Required for XARA to open a real sound card for transmit at all; it
      // refuses non-virtual playback without it.
      "--radio",
      ...xaraPttArgs(rt.ptt, rt.rigctldAddr),
      "--drive-db",
      String(driveLevelToVaraDb(rt.driveLevel)),
    ];
    if (rt.recordDir) {
      const stamp = (this.opts.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-");
      args.push("--record", path.join(rt.recordDir, `xara-${stamp}.wav`));
    }
    return args;
  }

  /** CoreAudio devices as XARA sees them, for mapping a profile's choice onto a UID. */
  async listDevices(timeoutMs = 10_000): Promise<XaraDeviceList> {
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        this.binaryPath,
        ["--config", "/dev/null", "--audio", "coreaudio", "--list-devices"],
        { timeout: timeoutMs, windowsHide: true, env: xaraEnv() },
        (err, out) => (err ? reject(new Error(`The VARA modem could not list audio devices: ${err.message}`)) : resolve(out)),
      );
    });
    return parseXaraDeviceList(stdout);
  }

  async start(readinessTimeoutMs = 10_000): Promise<void> {
    if (this.proc) throw new Error("xara already started");
    this.setState("starting");
    const binPath = this.binaryPath;
    const binary = await this.inspect();

    if (!binary.exists) {
      const msg = `The VARA modem (xara) was not found at ${binPath}. Run: npm run build:xara`;
      this.setState("failed", msg);
      throw new Error(msg);
    }
    if (!binary.matchesHost) {
      const msg =
        `xara at ${binPath} is ${binary.format}/${binary.arch}, which cannot run on ` +
        `${process.platform}/${process.arch}. Rebuild it: npm run build:xara`;
      this.setState("failed", msg);
      throw new Error(msg);
    }

    let args: string[];
    try {
      args = this.buildArgs();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setState("failed", msg);
      throw err;
    }

    // Before spawning, for the reason ArdopProcessManager.start gives: an
    // orphan on the port would satisfy the readiness poll and Pat would dial
    // through a modem on another profile's sound card.
    if (
      !(await isPortFree(this.commandPort)) ||
      !(await isPortFree(this.commandPort + 1)) ||
      !(await isPortFree(this.uiPort))
    ) {
      const msg =
        `Something is already listening on port ${this.commandPort}, ${this.commandPort + 1} or ${this.uiPort}, so the VARA modem ` +
        `cannot start. Quit any other VARA software, or use "Reset modem" to clear one left by WL2GO.`;
      this.setState("failed", msg);
      throw new Error(msg);
    }

    this.logStream = this.opts.createLogStream?.() ?? null;
    this.logStream?.write(`[xaraProcessManager] ${binPath} ${args.join(" ")}\n`);

    const proc = spawn(binPath, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: xaraEnv() });
    this.proc = proc;
    this.exitInfo = null;
    let lastOutput = "";

    if (this.logStream) {
      proc.stdout?.pipe(this.logStream, { end: false });
      proc.stderr?.pipe(this.logStream, { end: false });
    }
    const forward = (data: Buffer) => {
      const text = data.toString("utf8");
      // XARA says why it refused to start (a device, a PTT port) on its last
      // line; keep it for the error the operator reads.
      const lines = text.split("\n").filter((l) => l.trim());
      if (lines.length) lastOutput = lines[lines.length - 1]!.replace(/^xara:\s*/, "");
      this.opts.onOutput?.(text);
    };
    proc.stdout?.on("data", forward);
    proc.stderr?.on("data", forward);

    let spawnError: Error | null = null;
    proc.on("error", (err) => {
      spawnError = err;
    });
    proc.on("exit", (code, signal) => {
      this.exitInfo = `exited with code=${code} signal=${signal}`;
      this.logStream?.write(`\n[xaraProcessManager] ${this.exitInfo}\n`);
      this.proc = null;
      // A modem that died on its own takes its stream with it; without this
      // the client would retry a dead port for the rest of the app's life.
      this.stopTelemetry();
      // And says so: subscribers (the status lights) reset on a state change,
      // and a crashed modem is neither keyed nor receiving.
      if (this.state === "running") this.setState("failed", `xara ${this.exitInfo}`);
    });

    try {
      await waitForTcpPort(this.commandPort, readinessTimeoutMs, {
        label: "xara",
        shouldAbort: () => {
          if (spawnError) return `Failed to spawn xara at ${binPath}: ${spawnError.message}`;
          if (this.exitInfo) {
            return `xara ${this.exitInfo} before opening its command port${lastOutput ? `: ${lastOutput}` : ""}`;
          }
          return null;
        },
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.setState("failed", reason);
      await this.stop();
      throw new Error(reason);
    }

    this.startTelemetry();
    this.setState("running");
  }

  private startTelemetry(): void {
    this.telemetryRefusal = null;
    const each = (fn: (l: XaraTelemetryListener) => void) => {
      for (const l of this.listeners) {
        try {
          fn(l);
        } catch {
          // One bad listener must not starve the others of a PTT edge.
        }
      }
    };
    const client = new XaraTelemetryClient({
      port: this.uiPort,
      onStatus: (status) => each((l) => l.onStatus?.(status)),
      onTrace: (text) => each((l) => l.onTrace?.(text)),
      onRefused: (reason) => {
        this.telemetryRefusal = reason;
        this.logStream?.write(`[xaraProcessManager] telemetry off: ${reason}\n`);
        each((l) => l.onUnavailable?.(reason));
      },
      onError: (message) => this.logStream?.write(`[xaraProcessManager] ${message}\n`),
    });
    this.telemetry = client;
    client.connect();
  }

  private stopTelemetry(): void {
    this.telemetry?.close();
    this.telemetry = null;
  }

  async stop(timeoutMs = 4000): Promise<void> {
    this.stopTelemetry();
    const proc = this.proc;
    if (!proc) {
      if (this.state !== "failed") this.setState("stopped");
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        if (this.proc) proc.kill("SIGKILL");
        setTimeout(finish, 1000);
      }, timeoutMs);
      proc.once("exit", finish);
      proc.kill("SIGTERM");
    });
    this.logStream?.end();
    this.logStream = null;
    this.proc = null;
    if (this.state !== "failed") this.setState("stopped");
  }

  /** Force-kills the modem and reports whether its ports came free. See ArdopProcessManager.resetModem. */
  async resetModem(): Promise<{ ok: boolean; message: string }> {
    const wasRunning = this.proc !== null;
    if (this.proc) {
      this.proc.kill("SIGKILL");
      await this.stop(0);
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      if (
        (await isPortFree(this.commandPort)) &&
        (await isPortFree(this.commandPort + 1)) &&
        (await isPortFree(this.uiPort))
      ) {
        this.setState("idle");
        return {
          ok: true,
          message: wasRunning ? "The VARA modem was stopped and its ports are free." : "No VARA modem was running, and its ports are free.",
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return {
      ok: false,
      message:
        `Port ${this.commandPort} is still in use by a program WL2GO did not start. ` +
        `Quit any other VARA software, or restart the computer if you cannot find it.`,
    };
  }
}

/** The environment XARA runs in: the app's own, minus the one variable that would load saved settings. */
function xaraEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env["STATE_DIRECTORY"];
  return env;
}
