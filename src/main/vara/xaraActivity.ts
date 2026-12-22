// The status-bar TX/RX lights for a VARA session, fed from XARA's telemetry
// stream (xaraTelemetry.ts) instead of a console log.
//
// Same events, same ModemActivity, same IPC channel as the ARDOP tracker
// (ardop/modemActivity.ts), so the renderer cannot tell the modems apart --
// which is the point: an operator watching the lights should not have to know
// which modem is underneath.
//
// Where each signal comes from, so a XARA bump can re-verify them:
//
//   status.ptt              a LEVEL every 100 ms. Edges are derived here, so a
//                           missed message cannot leave TX lit.
//   status.busy rising      a signal arriving on the channel: "receiving".
//                           XARA also reports BUSY for its own tune tone,
//                           which the !ptt guard keeps off the RX light.
//   rx c<code> ...          station/hf.rs and fm.rs: a control frame decoded.
//   rx L<n> [+-z]           hf.rs: a data transmission, one char per frame:
//   rx rec<n> [+-]          fm.rs: '+'/'z' decoded, '-' failed. Any failure is
//                           "bad", as ARDOP's Decode FAIL is.
//   rx rec16 ...            fm.rs: a broadcast record, only logged when decoded.
//   tx cw                   hf.rs: the CW station ID is going out (US calls
//                           always ID). VARA FM has no CW ID.
//   status.state Qrt|Closing  hf/fm session.rs: the disconnect has begun.
//
// No final-ID watcher is fed: XARA sends DISCONNECTED only once its CW ID has
// finished (xara-arq hf/session.rs close()), so Pat -- and the teardown after
// it -- cannot cut the ID off.

import type { ModemActivity, RxIndicator } from "../../shared/ipcContract.ts";
import type { ModemActivityEvents } from "../ardop/modemActivity.ts";
import type { XaraStatus } from "./xaraTelemetry.ts";

const DATA_FRAMES = /^rx (?:L|rec)\d+ \[([^\]]*)\]/;
const CONTROL_FRAME = /^rx c\d+ /;
const BROADCAST = /^rx rec16 /;
const SIGN_OFF_STATES = new Set(["Qrt", "Closing"]);

export class XaraActivityTracker {
  private readonly events: ModemActivityEvents;
  private transmitting = false;
  private rx: RxIndicator = "idle";
  private linkState = "";
  private busy = false;

  constructor(events: ModemActivityEvents) {
    this.events = events;
  }

  /** One status tick from the stream. */
  onStatus(status: XaraStatus): void {
    if (status.ptt !== this.transmitting) this.events.onPtt?.(status.ptt);

    if (status.state !== this.linkState) {
      if (SIGN_OFF_STATES.has(status.state) && !SIGN_OFF_STATES.has(this.linkState)) this.events.onSignOff?.();
      this.linkState = status.state;
    }

    // A signal ARRIVING (busy's rising edge, not ours) is the counterpart of
    // ardopcf locking a leader: "receiving", until the decode verdict lands.
    // A verdict already showing otherwise stays, as the ARDOP lights do.
    const arriving = status.busy && !this.busy && !status.ptt;
    this.busy = status.busy;
    this.update(status.ptt, arriving ? "receiving" : this.rx);
  }

  /** One trace line from the stream. */
  onTrace(text: string): void {
    const t = text.trim();
    if (t.startsWith("tx cw")) {
      this.events.onIdStart?.();
      return;
    }
    const data = DATA_FRAMES.exec(t);
    if (data) {
      const frames = data[1] ?? "";
      if (frames.length > 0) this.update(this.transmitting, frames.includes("-") ? "bad" : "good");
      return;
    }
    if (CONTROL_FRAME.test(t) || BROADCAST.test(t)) this.update(this.transmitting, "good");
  }

  /** Back to idle-and-silent: the modem stopped, and a stale light lies. */
  reset(): void {
    this.linkState = "";
    this.busy = false;
    this.update(false, "idle");
  }

  private update(transmitting: boolean, rx: RxIndicator): void {
    if (transmitting === this.transmitting && rx === this.rx) return;
    this.transmitting = transmitting;
    this.rx = rx;
    const activity: ModemActivity = { transmitting, rx };
    this.events.onChange(activity);
  }
}
