/**
 * VARA HF and VARA FM sessions through ArdopConnectionManager, with every
 * subprocess faked: the ARDOP modem must never be touched, the clear-channel
 * check must listen on XARA's telemetry (never ardopcf's host socket), XARA
 * must get the mapped device UIDs and the profile's keying, and Pat must dial
 * a varahf:// or varafm:// URL.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ArdopConnectionManager, assessRadioReadiness } from "../ardop/ardopConnectionManager.ts";
import type { ArdopProcessManager } from "../ardop/ardopProcessManager.ts";
import type { PatConnectionManager } from "../pat/patConnectionManager.ts";
import type { XaraProcessManager, XaraRuntimeConfig, XaraTelemetryListener } from "./xaraProcessManager.ts";
import type { XaraStatus } from "./xaraTelemetry.ts";
import type { ChannelCheckEvent } from "../../shared/ipcContract.ts";
import type { FinalIdWatcher } from "../ardop/finalIdWatcher.ts";
import { defaultPtt, type RadioProfile } from "../../shared/configSchema.ts";
import type { AudioDevice, ConnectionState } from "../../shared/ipcContract.ts";

function device(over: Partial<AudioDevice>): AudioDevice {
  return {
    direction: "capture",
    index: 1,
    name: "USB Audio CODEC",
    hostApi: "Core Audio",
    maxChannels: 2,
    isDefault: false,
    supports12k: true,
    ...over,
  };
}

const PRESENT: AudioDevice[] = [
  device({ direction: "capture", index: 1 }),
  device({ direction: "playback", index: 2 }),
];

function varaProfile(over: Partial<RadioProfile> = {}): RadioProfile {
  return {
    id: "p1",
    name: "IC-7300 VARA",
    mode: "vara-hf",
    ardop: { hostPort: 8515 },
    vara: { bandwidth: 2300, fmWidth: "narrow" },
    hamlib: null,
    txMode: "auto",
    ptt: defaultPtt(),
    driveLevel: 100,
    busyDetLevel: 5,
    interface: {
      type: "usb",
      usb: {
        serialPort: null,
        audioInput: { name: "USB Audio CODEC", index: 1, hostApi: "Core Audio" },
        audioOutput: { name: "USB Audio CODEC", index: 2, hostApi: "Core Audio" },
      },
    },
    ...over,
  };
}

function status(busy: boolean): XaraStatus {
  const silent = { rms: -120, peak: -120, clip: 0 };
  return { rx: silent, tx: silent, ptt: false, busy, tuning: false, drive: -5, state: "Listen", sn: null };
}

interface HarnessOptions {
  /**
   * Busy levels XARA reports, one per status tick from start (5 ms apart); the
   * last repeats. Default: always clear. Empty: XARA never reports at all.
   */
  busy?: boolean[];
  /** Why telemetry is off for this run, as XaraProcessManager reports it. */
  telemetryUnavailable?: string | null;
  /** XARA dies this many ms after start. */
  diesAfterMs?: number;
  /** Answers the hold dialog, as the operator would. */
  onHold?: (manager: ArdopConnectionManager) => void;
}

function harness(profile: RadioProfile, opts: HarnessOptions = {}) {
  const calls: string[] = [];
  const checks: ChannelCheckEvent[] = [];
  let configured: XaraRuntimeConfig | null = null;
  const listeners = new Set<XaraTelemetryListener>();
  let latest: XaraStatus | null = null;
  let running = false;
  let ticker: ReturnType<typeof setInterval> | null = null;
  const script = opts.busy ?? [false];

  const stopTicking = () => {
    if (ticker) clearInterval(ticker);
    ticker = null;
  };

  // Only isRunning may be asked (Stop checks every modem); anything else is a bug.
  const ardop = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "isRunning") return () => false;
        return () => {
          throw new Error(`the ARDOP modem was touched (${String(prop)}) during a VARA session`);
        };
      },
    },
  ) as ArdopProcessManager;

  const xara = {
    listDevices: async () => ({
      capture: [{ uid: "UID-CODEC", name: "USB Audio CODEC" }],
      playback: [{ uid: "UID-CODEC", name: "USB Audio CODEC" }],
    }),
    configure(config: XaraRuntimeConfig) {
      configured = config;
      calls.push("xara-configure");
    },
    start: async () => {
      calls.push("xara-start");
      running = true;
      if (script.length === 0) return;
      let tick = 0;
      ticker = setInterval(() => {
        const busy = script[Math.min(tick++, script.length - 1)]!;
        latest = status(busy);
        for (const l of listeners) l.onStatus?.(latest);
      }, 5);
      if (opts.diesAfterMs !== undefined) {
        setTimeout(() => {
          running = false;
          stopTicking();
        }, opts.diesAfterMs);
      }
    },
    stop: async () => {
      calls.push("xara-stop");
      running = false;
      latest = null;
      stopTicking();
    },
    isRunning: () => running,
    subscribe(listener: XaraTelemetryListener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    latestStatus: () => latest,
    telemetryUnavailable: () => opts.telemetryUnavailable ?? null,
    resetModem: async () => {
      calls.push("xara-reset");
      return { ok: true, message: "" };
    },
  } as unknown as XaraProcessManager;

  const session = {
    beginModemStart(transport: string) {
      calls.push(`begin-modem-start:${transport}`);
    },
    beginChannelCheck() {
      calls.push("begin-channel-check");
    },
    failSession(reason: string) {
      calls.push(`fail:${reason}`);
    },
    connect: async (transport: string, url: string, context: { beforeFinish?: () => Promise<unknown> }) => {
      calls.push(`dial:${transport}:${url}`);
      await context.beforeFinish?.();
      return {} as ConnectionState;
    },
    abort: async () => {},
    getState: () => ({}) as ConnectionState,
  } as unknown as PatConnectionManager;

  // A sign-off watcher that would never let go: a VARA session must not wait on it.
  const watcher = {
    reset() {},
    wait: () => new Promise(() => {}),
    markAborted() {},
  } as unknown as FinalIdWatcher;

  const manager = new ArdopConnectionManager({
    getProfile: () => profile,
    listAudioDevices: async () => PRESENT,
    getModem: () => ardop,
    getVaraModem: () => xara,
    getRigctldAddr: () => "127.0.0.1:4532",
    getSession: () => session,
    getCallsign: () => "w1aw",
    getSignOffWaiter: () => watcher,
    createHostClient: () => {
      throw new Error("the ARDOP clear-channel check ran during a VARA session");
    },
    channelClearWindowMs: 40,
    varaTelemetryWaitMs: 100,
    onChannelCheck: (event) => {
      checks.push(event);
      if (event.promptOperator) opts.onHold?.(manager);
    },
  });

  return { manager, calls, checks, configured: () => configured };
}

describe("a VARA HF session", () => {
  it("starts XARA, skips the ARDOP-only steps, dials varahf, and always stops the modem", async () => {
    const { manager, calls, configured } = harness(varaProfile());
    await manager.connect({ target: "K0RMS" });

    assert.deepEqual(calls, [
      "begin-modem-start:varahf",
      "xara-configure",
      "xara-start",
      "begin-channel-check",
      "dial:varahf:varahf:///K0RMS?bw=2300",
      "xara-stop",
    ]);
    const config = configured();
    assert.equal(config?.callsign, "W1AW");
    assert.equal(config?.captureDevice, "UID-CODEC");
    assert.equal(config?.playbackDevice, "UID-CODEC");
    assert.equal(config?.bandwidth, 2300);
  });

  it("calls at a station row's own bandwidth over the profile's", async () => {
    const { manager, calls } = harness(varaProfile());
    await manager.connect({ target: "K0RMS", bandwidth: "500" });
    assert.ok(calls.includes("dial:varahf:varahf:///K0RMS?bw=500"));
  });

  it("ignores an ARDOP-style bandwidth and uses the profile's", async () => {
    const { manager, calls } = harness(varaProfile({ vara: { bandwidth: 2750, fmWidth: "narrow" } }));
    await manager.connect({ target: "K0RMS", bandwidth: "2000MAX" });
    assert.ok(calls.includes("dial:varahf:varahf:///K0RMS?bw=2750"));
  });

  it("hands XARA the rigctld address when the profile keys through rig control", async () => {
    const ptt = { method: "rigctld" as const, port: null, baud: 19200, keyHex: "", unkeyHex: "" };
    const { manager, configured } = harness(varaProfile({ ptt }));
    await manager.connect({ target: "K0RMS" });
    assert.equal(configured()?.rigctldAddr, "127.0.0.1:4532");
    assert.equal(configured()?.ptt.method, "rigctld");
  });

  it("waits out a channel that is busy from the start, then dials once it clears", async () => {
    const { manager, calls, checks } = harness(varaProfile(), { busy: [true, true, true, true, false] });
    await manager.connect({ target: "K0RMS" });
    const prompts = checks.filter((c) => c.promptOperator);
    assert.equal(prompts.length, 1, "the hold dialog is asked for once");
    assert.ok(checks.some((c) => c.phase === "monitoring"), "a fresh window ran after the hold");
    assert.equal(checks.at(-1)?.phase, "done");
    assert.ok(calls.includes("dial:varahf:varahf:///K0RMS?bw=2300"));
  });

  it("does not dial when the operator abandons a held call", async () => {
    const { manager, calls } = harness(varaProfile(), {
      busy: [true],
      onHold: (m) => m.channelDecision("abort"),
    });
    await manager.connect({ target: "K0RMS" });
    assert.equal(calls.some((c) => c.startsWith("dial:")), false);
    assert.ok(calls.some((c) => c.startsWith("fail:") && /clear channel/.test(c)));
    assert.ok(calls.includes("xara-stop"));
  });

  it("calls anyway when XARA's status stream is unavailable", async () => {
    const { manager, calls } = harness(varaProfile(), { telemetryUnavailable: "protocol 2" });
    await manager.connect({ target: "K0RMS" });
    assert.ok(calls.includes("dial:varahf:varahf:///K0RMS?bw=2300"));
  });

  it("calls anyway when XARA never reports at all", async () => {
    const { manager, calls } = harness(varaProfile(), { busy: [] });
    await manager.connect({ target: "K0RMS" });
    assert.ok(calls.includes("dial:varahf:varahf:///K0RMS?bw=2300"));
  });

  it("abandons the call when XARA dies during the check", async () => {
    const { manager, calls } = harness(varaProfile(), { busy: [true], diesAfterMs: 20 });
    await manager.connect({ target: "K0RMS" });
    assert.equal(calls.some((c) => c.startsWith("dial:")), false);
  });

  it("resets XARA, not ardopcf, on Stop", async () => {
    const { manager, calls } = harness(varaProfile());
    const result = await manager.abort();
    assert.equal(result.ok, true);
    assert.ok(calls.includes("xara-reset"));
  });
});

describe("a VARA FM session", () => {
  const fmProfile = (width: "narrow" | "wide" = "narrow") =>
    varaProfile({ name: "FT-991 VARA FM", mode: "vara-fm", vara: { bandwidth: 2300, fmWidth: width } });

  it("starts XARA in FM at the profile's width and dials varafm with no bandwidth", async () => {
    const { manager, calls, configured } = harness(fmProfile("wide"));
    await manager.connect({ target: "W1FM-10", bandwidth: "2300" });
    assert.ok(calls.includes("begin-modem-start:varafm"));
    assert.ok(calls.includes("dial:varafm:varafm:///W1FM-10"));
    assert.equal(configured()?.fmWidth, "wide");
  });

  it("runs the clear-channel check like VARA HF", async () => {
    const { manager, checks } = harness(fmProfile());
    await manager.connect({ target: "W1FM-10" });
    assert.ok(checks.some((c) => c.phase === "monitoring"));
  });

  it("refuses a system-default output too", () => {
    const profile = fmProfile();
    if (profile.interface.type !== "usb") throw new Error("fixture");
    profile.interface.usb.audioOutput = null;
    assert.equal(assessRadioReadiness(profile, PRESENT).ok, false);
  });
});

describe("assessRadioReadiness for VARA HF", () => {
  it("refuses a system-default output, which XARA would not transmit into", () => {
    const profile = varaProfile();
    if (profile.interface.type !== "usb") throw new Error("fixture");
    profile.interface.usb.audioOutput = null;
    const readiness = assessRadioReadiness(profile, [
      ...PRESENT,
      device({ direction: "playback", index: 3, name: "MacBook Pro Speakers", isDefault: true }),
    ]);
    assert.equal(readiness.ok, false);
    assert.match(String(readiness.reason), /not the system default/);
  });

  it("refuses to dial with a system-default output, rather than mapping it to the speakers", async () => {
    const profile = varaProfile();
    if (profile.interface.type !== "usb") throw new Error("fixture");
    profile.interface.usb.audioOutput = null;
    const { manager, calls } = harness(profile);
    await assert.rejects(manager.connect({ target: "K0RMS" }), /chosen by name/);
    assert.equal(calls.includes("xara-start"), false);
  });

  it("is ready with both devices named", () => {
    assert.equal(assessRadioReadiness(varaProfile(), PRESENT).ok, true);
  });
});

describe("describeModemFailure for XARA", () => {
  it("passes on XARA's own reason instead of guessing at the sound card", async () => {
    const { describeModemFailure } = await import("../ardop/ardopConnectionManager.ts");
    assert.equal(
      describeModemFailure(
        "xara exited with code=1 signal=null before opening its command port: no playback device named \"X\"",
      ),
      'The VARA modem did not start: no playback device named "X"',
    );
  });
});
