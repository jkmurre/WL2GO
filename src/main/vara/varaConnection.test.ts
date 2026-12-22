/**
 * A VARA HF session through ArdopConnectionManager, with every subprocess
 * faked: the ARDOP modem must never be touched, the clear-channel check (an
 * ardopcf host-socket feature) must not run, XARA must get the mapped device
 * UIDs and the profile's keying, and Pat must dial a varahf:// URL.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ArdopConnectionManager, assessRadioReadiness } from "../ardop/ardopConnectionManager.ts";
import type { ArdopProcessManager } from "../ardop/ardopProcessManager.ts";
import type { PatConnectionManager } from "../pat/patConnectionManager.ts";
import type { XaraProcessManager, XaraRuntimeConfig } from "./xaraProcessManager.ts";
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
    vara: { bandwidth: 2300 },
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

function harness(profile: RadioProfile) {
  const calls: string[] = [];
  let configured: XaraRuntimeConfig | null = null;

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
    },
    stop: async () => {
      calls.push("xara-stop");
    },
    isRunning: () => false,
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
  });

  return { manager, calls, configured: () => configured };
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
    const { manager, calls } = harness(varaProfile({ vara: { bandwidth: 2750 } }));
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

  it("resets XARA, not ardopcf, on Stop", async () => {
    const { manager, calls } = harness(varaProfile());
    const result = await manager.abort();
    assert.equal(result.ok, true);
    assert.ok(calls.includes("xara-reset"));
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
