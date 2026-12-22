/**
 * Turns the sound card a profile resolved to into the argument XARA opens.
 *
 * Profiles store devices in PortAudio's vocabulary (shared/audioSelection.ts),
 * because that is what ardopcf, the device pickers and the audio test all
 * speak. XARA talks to CoreAudio directly and takes either a device UID or an
 * EXACT device name, refusing a name that more than one device carries
 * (crates/xara/src/audio/coreaudio.rs `find`). So the device is resolved
 * exactly as it is for ardopcf -- same matching, same "not connected" and
 * "ambiguous" refusals -- and only then mapped across, by name, to a UID.
 *
 * Two identical USB dongles is an ordinary two-radio shack, and both show up
 * under one name in both lists. Both lists come from the same CoreAudio
 * device enumeration, in the same order, so the n-th "USB Audio Device" in
 * PortAudio's list is the n-th in XARA's. When the counts disagree there is no
 * safe pairing and the mapping refuses, rather than risk keying the wrong radio.
 *
 * Pure, so every branch is unit tested without hardware.
 */

import type { AudioDevice } from "../../shared/ipcContract.ts";

export interface XaraDevice {
  /** CoreAudio device UID: what is passed to --capture / --playback. */
  uid: string;
  /** The CoreAudio device name, as PortAudio also reports it. */
  name: string;
}

export interface XaraDeviceList {
  capture: XaraDevice[];
  playback: XaraDevice[];
}

/** Suffixes `xara --list-devices` appends to a description; not part of the name. */
const DESCRIPTION_SUFFIX = /, (virtual|aggregate)$/;

/**
 * Parses `xara --list-devices`:
 *
 *     coreaudio capture:
 *       BuiltInMicrophoneDevice  (MacBook Pro Microphone)
 *     coreaudio playback:
 *       BlackHole2ch_UID  (BlackHole 2ch, virtual)
 *
 * An entry is `UID  (description)`, or a bare name when the two are the same.
 */
export function parseXaraDeviceList(stdout: string): XaraDeviceList {
  const list: XaraDeviceList = { capture: [], playback: [] };
  let section: keyof XaraDeviceList | null = null;
  for (const raw of stdout.split("\n")) {
    const header = /^\S.*\b(capture|playback):\s*$/.exec(raw);
    if (header) {
      section = header[1] as keyof XaraDeviceList;
      continue;
    }
    if (!section || !/^\s+\S/.test(raw)) continue;
    const line = raw.trim();
    const entry = /^(.*?) {2}\((.*)\)$/.exec(line);
    const uid = entry ? entry[1]! : line;
    const name = entry ? entry[2]!.replace(DESCRIPTION_SUFFIX, "") : line;
    list[section].push({ uid, name });
  }
  return list;
}

export type XaraDeviceMapping = { ok: true; uid: string } | { ok: false; message: string };

/**
 * The XARA argument for one resolved PortAudio device.
 *
 * `device` null means the profile asked for the system default. XARA accepts a
 * default for capture, but with --radio it refuses one for playback: it will
 * not transmit into whatever macOS happens to be routing sound to, and that
 * refusal is right, so it is named here before anything is spawned.
 */
export function mapToXaraDevice(
  device: AudioDevice | null,
  portAudioDevices: readonly AudioDevice[],
  xara: XaraDeviceList,
  direction: "capture" | "playback",
): XaraDeviceMapping {
  const label = direction === "capture" ? "input" : "output";
  if (!device) {
    if (direction === "capture") return { ok: true, uid: "default" };
    return {
      ok: false,
      message:
        "VARA HF needs the radio's audio output chosen by name, not the system default, " +
        "so it can never transmit into the computer's speakers. Pick the output device in the profile.",
    };
  }

  const candidates = xara[direction].filter((d) => d.name === device.name);
  if (candidates.length === 1) return { ok: true, uid: candidates[0]!.uid };

  if (candidates.length === 0) {
    const available = xara[direction].map((d) => d.name);
    return {
      ok: false,
      message:
        `The audio ${label} "${device.name}" could not be found by the VARA modem. ` +
        (available.length ? `It can see: ${available.join(", ")}.` : `It found no audio ${label} devices at all.`),
    };
  }

  // Same name more than once: pair by position among the same-named devices.
  const twins = portAudioDevices
    .filter((d) => d.direction === direction && d.name === device.name)
    .sort((a, b) => a.index - b.index);
  const ordinal = twins.findIndex((d) => d.index === device.index);
  if (twins.length !== candidates.length || ordinal < 0) {
    return {
      ok: false,
      message:
        `There are several audio ${label}s called "${device.name}" and WL2GO cannot tell which one the VARA ` +
        `modem should use. Unplug the ones not connected to this radio, then try again.`,
    };
  }
  return { ok: true, uid: candidates[ordinal]!.uid };
}
