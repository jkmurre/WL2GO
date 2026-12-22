import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { XaraProcessManager, xaraPttArgs, type XaraRuntimeConfig } from "./xaraProcessManager.ts";
import { defaultPtt, icomPttCommands, type PttConfig } from "../../shared/configSchema.ts";

function runtime(over: Partial<XaraRuntimeConfig> = {}): XaraRuntimeConfig {
  return {
    callsign: "W1AW",
    bandwidth: 2300,
    captureDevice: "UID-IN",
    playbackDevice: "UID-OUT",
    ptt: defaultPtt(),
    driveLevel: 100,
    ...over,
  };
}

function args(over: Partial<XaraRuntimeConfig> = {}): string[] {
  const manager = new XaraProcessManager({ resourcesBinDir: "/nonexistent", now: () => new Date("2026-12-21T10:00:00Z") });
  manager.configure(runtime(over));
  return manager.buildArgs();
}

function flag(list: string[], name: string): string | undefined {
  const at = list.indexOf(name);
  return at === -1 ? undefined : list[at + 1];
}

const icom = (port: string, baud = 19200): PttConfig => ({ method: "cat", port, baud, ...icomPttCommands(0x94) });

describe("XaraProcessManager.buildArgs", () => {
  it("never reads XARA's own config file", () => {
    const list = args();
    assert.equal(flag(list, "--config"), "/dev/null");
    assert.equal(list.indexOf("--config"), 0, "first, so nothing else can be read before it");
  });

  it("binds loopback only, on VARA's ports, with KISS off and radio mode on", () => {
    const list = args();
    assert.equal(flag(list, "--addr"), "127.0.0.1");
    assert.equal(flag(list, "--port"), "8300");
    assert.equal(flag(list, "--kiss-port"), "off");
    assert.ok(list.includes("--radio"));
  });

  it("opens the telemetry port read-only, on loopback, and never with controls", () => {
    const list = args();
    assert.equal(flag(list, "--ui-port"), "8302");
    assert.equal(flag(list, "--ui-addr"), "127.0.0.1");
    // --ui-control is what would let a token holder key the radio.
    assert.equal(list.includes("--ui-control"), false);
    assert.equal(list.includes("--ui-token"), false);
    assert.equal(list.includes("--state-dir"), false);
  });

  it("runs VARA FM at the profile's width instead of an HF bandwidth", () => {
    const list = args({ fmWidth: "wide" });
    assert.equal(flag(list, "--fm"), "wide");
    assert.equal(list.includes("--hf"), false);
    assert.equal(flag(args({ fmWidth: null }), "--hf"), "2300");
  });

  it("passes the callsign, bandwidth and the mapped device UIDs", () => {
    const list = args({ bandwidth: 500 });
    assert.equal(flag(list, "--call"), "W1AW");
    assert.equal(flag(list, "--hf"), "500");
    assert.equal(flag(list, "--audio"), "coreaudio");
    assert.equal(flag(list, "--capture"), "UID-IN");
    assert.equal(flag(list, "--playback"), "UID-OUT");
  });

  it("maps full drive to XARA's own default and scales down in amplitude", () => {
    assert.equal(flag(args({ driveLevel: 100 }), "--drive-db"), "-5");
    assert.equal(flag(args({ driveLevel: 50 }), "--drive-db"), "-11");
    assert.equal(flag(args({ driveLevel: 0 }), "--drive-db"), "-30");
  });

  it("records only when asked, into the directory given", () => {
    assert.equal(args().includes("--record"), false);
    assert.equal(flag(args({ recordDir: "/logs/rx" }), "--record"), "/logs/rx/xara-2026-12-21T10-00-00-000Z.wav");
  });

  it("refuses to build arguments before it is configured", () => {
    const manager = new XaraProcessManager({ resourcesBinDir: "/nonexistent" });
    assert.throws(() => manager.buildArgs(), /not been configured/);
  });
});

describe("xaraPttArgs", () => {
  it("keys VOX profiles by VOX", () => {
    assert.deepEqual(xaraPttArgs(defaultPtt(), null), ["--ptt", "vox"]);
  });

  it("asserts RTS on the profile's port", () => {
    const ptt: PttConfig = { method: "rts", port: "/dev/cu.usbserial-1", baud: 9600, keyHex: "", unkeyHex: "" };
    assert.deepEqual(xaraPttArgs(ptt, null), ["--ptt", "rts:/dev/cu.usbserial-1"]);
  });

  it("keys through WL2GO's rigctld itself", () => {
    const ptt: PttConfig = { method: "rigctld", port: null, baud: 19200, keyHex: "", unkeyHex: "" };
    assert.deepEqual(xaraPttArgs(ptt, "127.0.0.1:4532"), ["--ptt", "rigctld:127.0.0.1:4532"]);
  });

  it("refuses rig-control keying with no rig control running, rather than not keying", () => {
    const ptt: PttConfig = { method: "rigctld", port: null, baud: 19200, keyHex: "", unkeyHex: "" };
    assert.throws(() => xaraPttArgs(ptt, null), /rig control is not running/);
  });

  it("turns the Icom CI-V preset into XARA's protocol-level CAT", () => {
    assert.deepEqual(xaraPttArgs(icom("/dev/cu.usbmodem1"), null), ["--ptt", "cat:icom:/dev/cu.usbmodem1:19200:94"]);
  });

  it("refuses raw hex it cannot express, and baud rates XARA cannot open", () => {
    const raw: PttConfig = { method: "cat", port: "/dev/cu.x", baud: 19200, keyHex: "AA", unkeyHex: "BB" };
    assert.throws(() => xaraPttArgs(raw, null), /Icom CI-V preset/);
    assert.throws(() => xaraPttArgs(icom("/dev/cu.x", 14400), null), /14400 baud/);
  });
});
