import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { parseXaraStreamLine, xaraHelloRefusal, XaraTelemetryClient, type XaraStatus } from "./xaraTelemetry.ts";

// Captured from the real xara v0.2.0 --ui-port /stream (see the probe in the
// VARA parity plan), not written from the source.
const HELLO =
  '{"t":"hello","v":1,"version":"0.2.0","mode":"hf","replay":1,"control":false,"locked":false,"meter_floor":-120,"drive_min":-30,"tune_limit":20,"span":3000}';
const STATUS =
  '{"t":"status","ts":1.4,"rx":{"rms":-120,"peak":-120,"clip":0},"tx":{"rms":-120,"peak":-120,"clip":0},"ptt":false,"busy":false,"tuning":false,"tune_left":0,"drive":-5,"state":"Listen","level":1,"peer":"","bw":"2300","passband":[350,2650],"attempts":0,"retries":15,"afc":0,"sn":null,"bitrate":null,"buffer":0,"calls":["N1CALL"],"dropped":0,"listen":true,"session":null,"sessions":[],"heard":[],"probe":null}';
const TUNING =
  '{"t":"status","ts":2.3,"rx":{"rms":-120,"peak":-120,"clip":0},"tx":{"rms":-16.4,"peak":-13.39,"clip":0},"ptt":true,"busy":true,"tuning":true,"tune_left":59,"drive":-10,"state":"Listen","sn":null}';
const BUSY_EVENT = '{"t":"host","ts":2.2,"line":"BUSY ON","kind":"busy","on":true}';
const TRACE = '{"t":"trace","ts":0,"text":"expect [] x1"}';

describe("parseXaraStreamLine", () => {
  it("reads the hello", () => {
    assert.deepEqual(parseXaraStreamLine(HELLO), { t: "hello", v: 1, version: "0.2.0", mode: "hf", control: false });
  });

  it("reads a status down to the fields WL2GO uses", () => {
    assert.deepEqual(parseXaraStreamLine(STATUS), {
      t: "status",
      rx: { rms: -120, peak: -120, clip: 0 },
      tx: { rms: -120, peak: -120, clip: 0 },
      ptt: false,
      busy: false,
      tuning: false,
      drive: -5,
      state: "Listen",
      sn: null,
    });
    const tuning = parseXaraStreamLine(TUNING);
    assert.equal(tuning?.t === "status" && tuning.ptt && tuning.tuning && tuning.drive, -10);
  });

  it("reads host events and traces", () => {
    assert.deepEqual(parseXaraStreamLine(BUSY_EVENT), { t: "host", kind: "busy", line: "BUSY ON", on: true });
    assert.deepEqual(parseXaraStreamLine(TRACE), { t: "trace", text: "expect [] x1" });
  });

  it("ignores what it does not know, and anything that is not JSON", () => {
    assert.equal(parseXaraStreamLine('{"t":"waterfall","row":1}'), null);
    assert.equal(parseXaraStreamLine("not json"), null);
    assert.equal(parseXaraStreamLine(""), null);
    assert.equal(parseXaraStreamLine("[1,2]"), null);
  });

  it("reads a status with fields missing as silent, unkeyed and clear", () => {
    const parsed = parseXaraStreamLine('{"t":"status"}');
    assert.ok(parsed?.t === "status");
    assert.equal(parsed.ptt, false);
    assert.equal(parsed.busy, false);
    assert.equal(parsed.rx.peak, -120);
  });
});

describe("xaraHelloRefusal", () => {
  it("accepts protocol 1 without controls", () => {
    assert.equal(xaraHelloRefusal({ v: 1, control: false }), null);
  });

  it("refuses another protocol, and a stream that has controls", () => {
    assert.match(String(xaraHelloRefusal({ v: 2, control: false })), /version 2/);
    assert.match(String(xaraHelloRefusal({ v: 1, control: true })), /controls enabled/);
  });
});

describe("XaraTelemetryClient", () => {
  it("follows a real HTTP NDJSON stream, split across chunks", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(HELLO + "\n" + STATUS.slice(0, 40));
      setTimeout(() => res.write(STATUS.slice(40) + "\n" + TUNING + "\n"), 10);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const statuses: XaraStatus[] = [];
    const client = new XaraTelemetryClient({ port, onStatus: (s) => statuses.push(s) });
    try {
      client.connect();
      for (let i = 0; i < 100 && statuses.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(statuses.length, 2);
      assert.equal(statuses[1]?.ptt, true);
      assert.equal(client.status?.drive, -10);
    } finally {
      client.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("stops listening after a refused hello", () => {
    let refused = "";
    const statuses: XaraStatus[] = [];
    const client = new XaraTelemetryClient({ port: 1, onRefused: (r) => (refused = r), onStatus: (s) => statuses.push(s) });
    client.handleLine(HELLO.replace('"v":1', '"v":2'));
    assert.match(refused, /version 2/);
    client.close();
  });
});
