import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildVaraUrl, parseVaraRmsUrl } from "./varaUrl.ts";
import { toStationRow } from "./stationList.ts";

describe("buildVaraUrl", () => {
  it("builds Pat's empty-host varahf URL with the bandwidth", () => {
    assert.equal(buildVaraUrl({ target: "k0rms", bandwidth: "2300" }), "varahf:///K0RMS?bw=2300");
  });

  it("drops a bandwidth VARA HF does not have", () => {
    assert.equal(buildVaraUrl({ target: "K0RMS", bandwidth: "2000MAX" }), "varahf:///K0RMS");
  });

  it("tunes only with a rig behind it", () => {
    assert.equal(buildVaraUrl({ target: "K0RMS", dialKhz: 7101.5 }), "varahf:///K0RMS");
    assert.equal(
      buildVaraUrl({ target: "K0RMS", bandwidth: "500", dialKhz: 7101.5, rigConfigured: true }),
      "varahf:///K0RMS?bw=500&freq=7101.5",
    );
  });

  it("carries radio-only when the operator asked for it", () => {
    assert.equal(buildVaraUrl({ target: "K0RMS", radioOnly: true }), "varahf:///K0RMS?radio_only=true");
  });

  it("refuses an empty callsign", () => {
    assert.throws(() => buildVaraUrl({ target: " " }), /callsign/);
  });
});

describe("buildVaraUrl for VARA FM", () => {
  it("builds varafm with no bandwidth, keeping freq only with a rig", () => {
    assert.equal(buildVaraUrl({ transport: "varafm", target: "w1fm-10", bandwidth: "2300" }), "varafm:///W1FM-10");
    assert.equal(
      buildVaraUrl({ transport: "varafm", target: "W1FM-10", dialKhz: 145050, rigConfigured: true }),
      "varafm:///W1FM-10?freq=145050",
    );
    assert.equal(buildVaraUrl({ transport: "varafm", target: "W1FM-10", dialKhz: 145050 }), "varafm:///W1FM-10");
  });
});

describe("parseVaraRmsUrl", () => {
  it("keeps only the callsign and a valid bandwidth", () => {
    assert.deepEqual(parseVaraRmsUrl("varahf:///K0RMS?bw=2750&freq=7101.5&prehook=x"), {
      transport: "varahf",
      target: "K0RMS",
      bandwidth: "2750",
    });
    assert.deepEqual(parseVaraRmsUrl("varahf:///K0RMS?bw=9999"), {
      transport: "varahf",
      target: "K0RMS",
      bandwidth: null,
    });
  });

  it("reads VARA FM rows, which carry no bandwidth even if one is given", () => {
    assert.deepEqual(parseVaraRmsUrl("varafm:///W1FM-10?bw=2300&freq=145050"), {
      transport: "varafm",
      target: "W1FM-10",
      bandwidth: null,
    });
  });

  it("does not match ARDOP", () => {
    assert.equal(parseVaraRmsUrl("ardop:///K0RMS"), null);
  });
});

describe("toStationRow with a VARA FM listing", () => {
  it("dials varafm and reads Wide from the mode string", () => {
    const wide = toStationRow({ callsign: "W1FM", modes: "VARA FM WIDE", url: "varafm:///W1FM?freq=145050" });
    assert.equal(wide?.dialUrl, "varafm:///W1FM");
    assert.equal(wide?.fmWide, true);
    const narrow = toStationRow({ callsign: "W1FM", modes: "VARA FM", url: "varafm:///W1FM" });
    assert.equal(narrow?.fmWide, false);
    const hf = toStationRow({ callsign: "K0RMS", modes: "VARA 2300", url: "varahf:///K0RMS?bw=2300" });
    assert.equal(hf?.fmWide, null);
  });
});

describe("toStationRow with a VARA HF listing", () => {
  it("dials a varahf row at its advertised bandwidth, stripped of everything else", () => {
    const row = toStationRow({ callsign: "K0RMS", modes: "VARA 2750", url: "varahf:///K0RMS?bw=2750&freq=7101.5" });
    assert.equal(row?.dialUrl, "varahf:///K0RMS?bw=2750");
    assert.equal(row?.bandwidth, "2750");
  });

  it("still dials ARDOP rows as ARDOP", () => {
    const row = toStationRow({ callsign: "K0RMS", modes: "ARDOP 2000", url: "ardop:///K0RMS?bw=2000MAX" });
    assert.equal(row?.dialUrl, "ardop:///K0RMS?bw=2000MAX");
  });
});
