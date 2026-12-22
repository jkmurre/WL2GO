// Builds and reads the varahf:// and varafm:// URLs handed to Pat's /api/connect.
//
// The VARA twin of ardopUrl.ts, and deliberately the same rules: the same
// empty-host shape Pat's own rmslist produces, `freq` only with a rig behind
// it (Pat fails the session before dialling on a freq= it has no VFO for), and
// nothing from a downloaded list survives except the callsign and bandwidth.
// VARA FM URLs carry no bandwidth at all: narrow or wide is the modem's own
// setting (`xara --fm`), not something a call can ask for.

import { isVaraHfBandwidth, VARA_HF_BANDWIDTHS, type VaraHfBandwidth } from "./configSchema.ts";

/** VARA HF bandwidths as the strings Pat's `bw=` and its rmslist use. */
export const VARA_HF_BANDWIDTH_STRINGS = VARA_HF_BANDWIDTHS.map(String) as readonly `${VaraHfBandwidth}`[];

export function isVaraBandwidthString(value: string): value is `${VaraHfBandwidth}` {
  return isVaraHfBandwidth(Number(value)) && /^\d+$/.test(value);
}

/** Pat's two VARA transports. */
export type VaraTransport = "varahf" | "varafm";

export interface VaraUrlOptions {
  /** Default "varahf". */
  transport?: VaraTransport;
  target: string;
  /** VARA HF only: "500", "2300" or "2750"; anything else is dropped and the modem's default stands. */
  bandwidth?: string | null;
  /** Dial frequency in kHz. Ignored unless `rigConfigured`. See ardopUrl.ts. */
  dialKhz?: number | null;
  rigConfigured?: boolean;
  /** Winlink hybrid Radio-Only mode. See ardopUrl.ts. */
  radioOnly?: boolean;
}

export function buildVaraUrl(options: VaraUrlOptions): string {
  const target = options.target.trim().toUpperCase();
  if (!target) throw new Error("A VARA call needs a station callsign.");

  const transport = options.transport ?? "varahf";
  const params = new URLSearchParams();
  const bandwidth = options.bandwidth?.trim();
  if (transport === "varahf" && bandwidth && isVaraBandwidthString(bandwidth)) params.set("bw", bandwidth);
  const khz = options.dialKhz;
  if (options.rigConfigured && typeof khz === "number" && Number.isFinite(khz) && khz > 0) {
    params.set("freq", String(Number(khz.toFixed(3))));
  }
  if (options.radioOnly) params.set("radio_only", "true");

  const query = params.toString();
  const base = `${transport}:///${encodeURIComponent(target)}`;
  return query ? `${base}?${query}` : base;
}

export interface ParsedVaraRmsUrl {
  transport: VaraTransport;
  target: string;
  /** VARA HF's advertised bandwidth; always null for VARA FM. */
  bandwidth: `${VaraHfBandwidth}` | null;
}

/**
 * Reads a varahf:// or varafm:// URL from Pat's rmslist. Only the transport,
 * callsign and (HF) bandwidth are kept, for the reasons parseRmsUrl in
 * ardopUrl.ts gives.
 */
export function parseVaraRmsUrl(raw: string): ParsedVaraRmsUrl | null {
  const match = /^(varahf|varafm):\/\/\/?([^/?#]+)(\?.*)?$/i.exec(raw.trim());
  if (!match) return null;
  const transport = match[1]!.toLowerCase() as VaraTransport;
  const target = decodeURIComponent(match[2] ?? "").trim().toUpperCase();
  if (!target) return null;
  const advertised = transport === "varahf" && match[3] ? new URLSearchParams(match[3]).get("bw") : null;
  return { transport, target, bandwidth: advertised && isVaraBandwidthString(advertised) ? advertised : null };
}
