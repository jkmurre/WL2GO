// XARA's read-only telemetry stream: GET /stream on its --ui-port, NDJSON.
//
// This is how WL2GO sees a VARA modem during a session at all. XARA keeps ONE
// client on its command port (xara-host server.rs refuses a second), and Pat
// holds it -- the same limit ardopcf has, which is why the ARDOP lights read
// the console instead. XARA's stream is the better source: structured, one
// status object every 100 ms carrying PTT and busy as LEVELS (so a missed edge
// cannot freeze a light), plus the trace lines that say what was decoded.
//
// Read-only by construction, not by our good manners: XARA is never given
// --ui-control, so it has no token and refuses every control on this port
// (tnc_main.rs ui_token, server.rs token_ok). Nothing here can key a radio.
//
// Verified against the real binary (v0.2.0): the first line is
//   {"t":"hello","v":1,"version":"0.2.0","mode":"hf","control":false,...}
// then status every tick, with host and trace events in between.

import * as http from "node:http";
import { LOOPBACK_HOST } from "../util/loopback.ts";

/** The stream protocol this parser was written against (xara-ui messages.rs PROTOCOL). */
export const XARA_STREAM_PROTOCOL = 1;

export interface XaraMeter {
  /** dBFS; XARA's floor is -120. */
  rms: number;
  peak: number;
  clip: number;
}

export interface XaraStatus {
  rx: XaraMeter;
  tx: XaraMeter;
  ptt: boolean;
  busy: boolean;
  tuning: boolean;
  /** TX drive XARA is actually at, in dB. */
  drive: number;
  /** The ARQ state, as XARA's Debug name: "Listen", "Calling", "Qrt", "Closing"... */
  state: string;
  sn: number | null;
}

export type XaraStreamMessage =
  | { t: "hello"; v: number; version: string; mode: string; control: boolean }
  | ({ t: "status" } & XaraStatus)
  | { t: "trace"; text: string }
  | { t: "host"; kind: string; line: string; on?: boolean };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function meter(raw: unknown): XaraMeter {
  const r = isRecord(raw) ? raw : {};
  return { rms: num(r["rms"], -120), peak: num(r["peak"], -120), clip: num(r["clip"], 0) };
}

/**
 * One stream line as a typed message, or null for anything else.
 *
 * Unknown types (waterfall, settings, notice...) are null rather than errors:
 * XARA may add messages, and ignoring them is the right response to all of
 * them. A known type with fields missing gets safe defaults -- silence, not
 * keyed, not busy -- for the same reason the lights reset when a modem stops.
 */
export function parseXaraStreamLine(line: string): XaraStreamMessage | null {
  const text = line.trim();
  if (!text) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  switch (raw["t"]) {
    case "hello":
      return {
        t: "hello",
        v: num(raw["v"], 0),
        version: typeof raw["version"] === "string" ? raw["version"] : "",
        mode: typeof raw["mode"] === "string" ? raw["mode"] : "",
        control: raw["control"] === true,
      };
    case "status":
      return {
        t: "status",
        rx: meter(raw["rx"]),
        tx: meter(raw["tx"]),
        ptt: raw["ptt"] === true,
        busy: raw["busy"] === true,
        tuning: raw["tuning"] === true,
        drive: num(raw["drive"], 0),
        state: typeof raw["state"] === "string" ? raw["state"] : "",
        sn: typeof raw["sn"] === "number" && Number.isFinite(raw["sn"]) ? raw["sn"] : null,
      };
    case "trace":
      return typeof raw["text"] === "string" ? { t: "trace", text: raw["text"] } : null;
    case "host": {
      if (typeof raw["kind"] !== "string") return null;
      const msg: XaraStreamMessage = {
        t: "host",
        kind: raw["kind"],
        line: typeof raw["line"] === "string" ? raw["line"] : "",
      };
      if (typeof raw["on"] === "boolean") msg.on = raw["on"];
      return msg;
    }
    default:
      return null;
  }
}

/**
 * Why a stream cannot be trusted, or null when it can.
 *
 * A different protocol version is refused rather than read loosely: a field
 * that changed meaning would light the TX lamp at the wrong time, or tell the
 * channel check a busy channel is clear. A stream that claims control is
 * refused too -- WL2GO never asks for it, so one that has it is not ours.
 */
export function xaraHelloRefusal(hello: { v: number; control: boolean }): string | null {
  if (hello.v !== XARA_STREAM_PROTOCOL) {
    return `The VARA modem's status stream is version ${hello.v}; this WL2GO reads version ${XARA_STREAM_PROTOCOL}.`;
  }
  if (hello.control) return "The VARA modem's status stream has controls enabled, which WL2GO never asks for.";
  return null;
}

export interface XaraTelemetryOptions {
  port: number;
  host?: string;
  onStatus?: (status: XaraStatus) => void;
  onTrace?: (text: string) => void;
  onHost?: (msg: { kind: string; line: string; on?: boolean }) => void;
  /** The stream was refused (protocol) -- it will not be retried. */
  onRefused?: (reason: string) => void;
  onError?: (message: string) => void;
  /** Delay before reconnecting a dropped stream. Default 500 ms. */
  retryMs?: number;
}

/**
 * Follows /stream for as long as it is open, reconnecting while XARA runs.
 *
 * Reconnection matters at startup: the UI port opens a moment after the
 * command port the process manager waits on, so the first attempt can be
 * refused. A refusal on protocol grounds is final.
 */
export class XaraTelemetryClient {
  private readonly opts: XaraTelemetryOptions;
  private req: http.ClientRequest | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private refused = false;
  private connectedOnce = false;
  private latest: XaraStatus | null = null;

  constructor(options: XaraTelemetryOptions) {
    this.opts = options;
  }

  /** The most recent status, or null before the first one arrives. */
  get status(): XaraStatus | null {
    return this.latest;
  }

  connect(): void {
    if (this.closed || this.refused || this.req) return;
    const req = http.get(
      { host: this.opts.host ?? LOOPBACK_HOST, port: this.opts.port, path: "/stream", headers: { host: `${LOOPBACK_HOST}:${this.opts.port}` } },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          this.opts.onError?.(`status stream answered HTTP ${res.statusCode}`);
          this.req = null;
          this.scheduleRetry();
          return;
        }
        this.connectedOnce = true;
        res.setEncoding("utf8");
        let buffer = "";
        res.on("data", (chunk: string) => {
          buffer += chunk;
          let newline: number;
          while ((newline = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            this.handleLine(line);
            if (this.refused || this.closed) {
              req.destroy();
              return;
            }
          }
        });
        res.on("end", () => {
          this.req = null;
          this.scheduleRetry();
        });
        res.on("error", () => undefined);
      },
    );
    req.on("error", (err) => {
      // Refused connections before the first success are the ordinary startup
      // race, not worth logging every 500 ms.
      if (this.connectedOnce) this.opts.onError?.(`status stream: ${err.message}`);
      this.req = null;
      this.scheduleRetry();
    });
    this.req = req;
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.req?.destroy();
    this.req = null;
    this.latest = null;
  }

  /** Exposed for tests: feed one line as if it came off the socket. */
  handleLine(line: string): void {
    const msg = parseXaraStreamLine(line);
    if (!msg) return;
    switch (msg.t) {
      case "hello": {
        const refusal = xaraHelloRefusal(msg);
        if (refusal) {
          this.refused = true;
          this.opts.onRefused?.(refusal);
        }
        return;
      }
      case "status": {
        const { t: _t, ...status } = msg;
        this.latest = status;
        this.opts.onStatus?.(status);
        return;
      }
      case "trace":
        this.opts.onTrace?.(msg.text);
        return;
      case "host":
        this.opts.onHost?.(msg);
        return;
    }
  }

  private scheduleRetry(): void {
    if (this.closed || this.refused || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, this.opts.retryMs ?? 500);
  }
}
