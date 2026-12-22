import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mapToXaraDevice, parseXaraDeviceList, type XaraDeviceList } from "./xaraDevices.ts";
import type { AudioDevice } from "../../shared/ipcContract.ts";

// Verbatim shape of `xara --list-devices` on macOS.
const LISTING = `coreaudio capture:
  84AA8A4D-FBDB-4C24-A51D-261000000003  (iPhone Microphone)
  AppleUSBAudioEngine:C-Media Electronics Inc.:USB Audio Device:2120000:2,1  (USB Audio Device)
  BuiltInMicrophoneDevice  (MacBook Pro Microphone)
coreaudio playback:
  AppleUSBAudioEngine:C-Media Electronics Inc.:USB Audio Device:2120000:2,1  (USB Audio Device)
  BlackHole2ch_UID  (BlackHole 2ch, virtual)
  BuiltInSpeakerDevice  (MacBook Pro Speakers)
  SameNameDevice
`;

function pa(over: Partial<AudioDevice>): AudioDevice {
  return {
    direction: "playback",
    index: 1,
    name: "USB Audio Device",
    hostApi: "Core Audio",
    maxChannels: 2,
    isDefault: false,
    supports12k: true,
    ...over,
  };
}

describe("parseXaraDeviceList", () => {
  it("reads UIDs and names per direction, dropping the virtual/aggregate suffix", () => {
    const list = parseXaraDeviceList(LISTING);
    assert.equal(list.capture.length, 3);
    assert.deepEqual(list.capture[1], {
      uid: "AppleUSBAudioEngine:C-Media Electronics Inc.:USB Audio Device:2120000:2,1",
      name: "USB Audio Device",
    });
    assert.deepEqual(list.playback[1], { uid: "BlackHole2ch_UID", name: "BlackHole 2ch" });
    // A bare entry is a device whose UID and name are the same.
    assert.deepEqual(list.playback[3], { uid: "SameNameDevice", name: "SameNameDevice" });
  });

  it("returns empty lists for output it does not recognise", () => {
    assert.deepEqual(parseXaraDeviceList("xara: something went wrong\n"), { capture: [], playback: [] });
  });
});

describe("mapToXaraDevice", () => {
  const xara = parseXaraDeviceList(LISTING);

  it("maps a uniquely named device to its UID", () => {
    const device = pa({ index: 3 });
    const mapped = mapToXaraDevice(device, [device], xara, "playback");
    assert.deepEqual(mapped, {
      ok: true,
      uid: "AppleUSBAudioEngine:C-Media Electronics Inc.:USB Audio Device:2120000:2,1",
    });
  });

  it("lets capture use the system default", () => {
    assert.deepEqual(mapToXaraDevice(null, [], xara, "capture"), { ok: true, uid: "default" });
  });

  it("refuses the system default for playback, which XARA would refuse under --radio anyway", () => {
    const mapped = mapToXaraDevice(null, [], xara, "playback");
    assert.equal(mapped.ok, false);
    assert.match(mapped.ok ? "" : mapped.message, /chosen by name/);
  });

  it("names what it can see when the device is missing", () => {
    const device = pa({ name: "Elsewhere" });
    const mapped = mapToXaraDevice(device, [device], xara, "playback");
    assert.equal(mapped.ok, false);
    assert.match(mapped.ok ? "" : mapped.message, /"Elsewhere".*MacBook Pro Speakers/);
  });

  it("pairs identical twins by position, so the chosen dongle is the one that transmits", () => {
    const twins: XaraDeviceList = {
      capture: [],
      playback: [
        { uid: "UID-A", name: "USB Audio Device" },
        { uid: "UID-B", name: "USB Audio Device" },
      ],
    };
    const first = pa({ index: 4 });
    const second = pa({ index: 7 });
    const all = [second, pa({ index: 2, name: "Other" }), first];
    assert.deepEqual(mapToXaraDevice(first, all, twins, "playback"), { ok: true, uid: "UID-A" });
    assert.deepEqual(mapToXaraDevice(second, all, twins, "playback"), { ok: true, uid: "UID-B" });
  });

  it("refuses twins it cannot pair rather than guessing which radio keys", () => {
    const twins: XaraDeviceList = {
      capture: [],
      playback: [
        { uid: "UID-A", name: "USB Audio Device" },
        { uid: "UID-B", name: "USB Audio Device" },
      ],
    };
    const only = pa({ index: 4 });
    const mapped = mapToXaraDevice(only, [only], twins, "playback");
    assert.equal(mapped.ok, false);
    assert.match(mapped.ok ? "" : mapped.message, /several audio outputs/);
  });
});
