// Builds and reads the varahf:// URLs handed to Pat's /api/connect.
//
// The VARA HF twin of ardopUrl.ts, and deliberately the same rules: the same
// empty-host shape Pat's own rmslist produces, `freq` only with a rig behind
// it (Pat fails the session before dialling on a freq= it has no VFO for), and
// nothing from a downloaded list survives except the callsign and bandwidth.

import { isVaraHfBandwidth, VARA_HF_BANDWIDTHS, type VaraHfBandwidth } from "./configSchema.ts";

/** VARA HF bandwidths as the strings Pat's `bw=` and its rmslist use. */
export const VARA_HF_BANDWIDTH_STRINGS = VARA_HF_BANDWIDTHS.map(String) as readonly `${VaraHfBandwidth}`[];

export function isVaraBandwidthString(value: string): value is `${VaraHfBandwidth}` {
  return isVaraHfBandwidth(Number(value)) && /^\d+$/.test(value);
}

export interface VaraUrlOptions {
  target: string;
  /** "500", "2300" or "2750"; anything else is dropped and the modem's default stands. */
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

  const params = new URLSearchParams();
  const bandwidth = options.bandwidth?.trim();
  if (bandwidth && isVaraBandwidthString(bandwidth)) params.set("bw", bandwidth);
  const khz = options.dialKhz;
  if (options.rigConfigured && typeof khz === "number" && Number.isFinite(khz) && khz > 0) {
    params.set("freq", String(Number(khz.toFixed(3))));
  }
  if (options.radioOnly) params.set("radio_only", "true");

  const query = params.toString();
  const base = `varahf:///${encodeURIComponent(target)}`;
  return query ? `${base}?${query}` : base;
}

export interface ParsedVaraRmsUrl {
  target: string;
  bandwidth: `${VaraHfBandwidth}` | null;
}

/**
 * Reads a varahf:// URL from Pat's rmslist. Only the callsign and bandwidth
 * are kept, for the reasons parseRmsUrl in ardopUrl.ts gives. VARA FM rows
 * are `varafm://` and are not matched: WL2GO does not offer VARA FM yet.
 */
export function parseVaraRmsUrl(raw: string): ParsedVaraRmsUrl | null {
  const match = /^varahf:\/\/\/?([^/?#]+)(\?.*)?$/i.exec(raw.trim());
  if (!match) return null;
  const target = decodeURIComponent(match[1] ?? "").trim().toUpperCase();
  if (!target) return null;
  const advertised = match[2] ? new URLSearchParams(match[2]).get("bw") : null;
  return { target, bandwidth: advertised && isVaraBandwidthString(advertised) ? advertised : null };
}
