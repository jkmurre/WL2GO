/**
 * End to end, with no radio and nothing installed: two XARA modems joined by
 * WL2GO's own AirLink, each driven by its own Pat, exchange a real Winlink
 * message peer to peer. Nothing touches CoreAudio, a serial port or the
 * network; neither modem is given --radio, so nothing can key a transmitter.
 *
 * Takes a few minutes, so it only runs when asked:
 *
 *   npm run build:pat && npm run build:xara
 *   WL2GO_LOOPBACK=1 node --test src/main/vara/xaraLoopback.integration.test.ts
 *
 * WL2GO_LOOPBACK_KEEP=1 keeps the temp directory (logs, Pat mailboxes, and a
 * WAV of what each modem heard) for inspection.
 */

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { toneBurst } from "../audio/airChannel.ts";
import { AirLink } from "../audio/airLink.ts";
import { PatApiClient } from "../pat/patApiClient.ts";
import { PatProcessManager } from "../pat/patProcessManager.ts";
import { findFreeLoopbackPort, waitForTcpPort } from "../util/tcpProbe.ts";
import { buildVaraUrl } from "../../shared/varaUrl.ts";
import type { ModemActivity } from "../../shared/ipcContract.ts";
import { XaraActivityTracker } from "./xaraActivity.ts";
import { XaraTelemetryClient, type XaraStatus } from "./xaraTelemetry.ts";

const ENABLED = process.env["WL2GO_LOOPBACK"] === "1";
const KEEP = process.env["WL2GO_LOOPBACK_KEEP"] === "1";
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const BIN_DIR = path.join(REPO, "resources/bin");
const XARA = process.env["XARA_BIN"] ?? path.join(BIN_DIR, process.platform, process.arch, "xara");
// XARA validates callsigns, so these must look real; they never leave the machine.
const CALL_A = "N1CALL";
const CALL_B = "N2CALL";

interface Mode {
  name: string;
  xara: string[];
  transport: "varahf" | "varafm";
  url: string;
}

// Dialled with WL2GO's own URL builder, as a session would.
const MODES: Mode[] = [
  {
    name: "VARA HF 2300",
    xara: ["--hf", "2300"],
    transport: "varahf",
    url: buildVaraUrl({ transport: "varahf", target: CALL_B, bandwidth: "2300" }),
  },
  {
    name: "VARA FM narrow",
    xara: ["--fm", "narrow"],
    transport: "varafm",
    url: buildVaraUrl({ transport: "varafm", target: CALL_B, bandwidth: "2300" }),
  },
];

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()!();
    } catch {
      // best effort: keep tearing down
    }
  }
});

/**
 * A base port whose next two are free too: XARA takes base (command),
 * base+1 (data) and, here, base+2 (telemetry). `avoid` lists bases already handed out: a port the OS just
 * reported free is not reserved, so it can come back again.
 */
async function freePortPair(avoid: readonly number[] = []): Promise<number> {
  for (let i = 0; i < 20; i++) {
    const p = await findFreeLoopbackPort();
    if (avoid.some((q) => Math.abs(q - p) <= 2)) continue;
    const free = (port: number) =>
      new Promise<boolean>((resolve) => {
        const s = net.createServer();
        s.once("error", () => resolve(false));
        s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
      });
    if ((await free(p + 1)) && (await free(p + 2))) return p;
  }
  throw new Error("no free port pair");
}

function workDir(): string {
  // Short on purpose: Unix socket paths are capped at 103 bytes.
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wl2go-lb-"));
  cleanups.push(() => (KEEP ? console.log(`kept ${d}`) : fs.rmSync(d, { recursive: true, force: true })));
  return d;
}

interface Xara {
  proc: ChildProcess;
  log: () => string;
  port: number;
  /** The read-only telemetry port, as WL2GO opens it in a session. */
  uiPort: number;
}

/**
 * WL2GO's own telemetry client and activity tracker on a XARA, exactly as
 * index.ts wires them for a session: what the status bar would have shown.
 */
function watch(x: Xara) {
  const changes: ModemActivity[] = [];
  const statuses: XaraStatus[] = [];
  const stages: string[] = [];
  const tracker = new XaraActivityTracker({
    onChange: (a) => changes.push(a),
    onSignOff: () => stages.push("sign-off"),
    onIdStart: () => stages.push("id"),
  });
  const client = new XaraTelemetryClient({
    port: x.uiPort,
    onStatus: (st) => {
      statuses.push(st);
      tracker.onStatus(st);
    },
    onTrace: (t) => tracker.onTrace(t),
  });
  client.connect();
  cleanups.push(() => client.close());
  return { changes, statuses, stages };
}

async function startXara(call: string, mode: Mode, socketPath: string, logFile: string, port: number): Promise<Xara> {
  const args = [
    "--call", call, ...mode.xara,
    "--audio", "sock", "--capture", socketPath, "--playback", socketPath,
    "--port", String(port), "--kiss-port", "off",
    "--ui-port", String(port + 2), "--ui-addr", "127.0.0.1",
  ];
  const out = fs.createWriteStream(logFile);
  let text = "";
  const proc = spawn(XARA, args, { stdio: ["ignore", "pipe", "pipe"] });
  for (const s of [proc.stdout!, proc.stderr!]) {
    s.on("data", (b: Buffer) => {
      text += b.toString();
      out.write(b);
    });
  }
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        if (proc.exitCode !== null || proc.signalCode !== null) return out.end(resolve);
        proc.once("exit", () => out.end(resolve));
        proc.kill("SIGTERM");
      }),
  );
  await waitForTcpPort(port, 10_000, {
    label: `xara ${call}`,
    shouldAbort: () => (proc.exitCode !== null ? `xara ${call} exited: ${text.trim()}` : null),
  });
  return { proc, log: () => text, port, uiPort: port + 2 };
}

/**
 * Pat keeps state (CMS-check caches, rmslist, forms) under the XDG base
 * directories, which on macOS default to the operator's real
 * ~/Library/Application Support/pat. Each test Pat gets its own instead, so
 * a test never reads or writes the operator's Pat state.
 */
class IsolatedPat extends PatProcessManager {
  private readonly xdg: Record<string, string>;
  constructor(xdg: Record<string, string>, opts: ConstructorParameters<typeof PatProcessManager>[0]) {
    super(opts);
    this.xdg = xdg;
  }
  override buildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return { ...super.buildEnv(base), ...this.xdg };
  }
}

/**
 * Before every connect, peer to peer included, Pat asks the Winlink CMS API
 * whether the account exists (app/account_activation.go, app/winlink_api.go)
 * and prompts if it cannot confirm. Pre-seeding the caches those checks
 * consult keeps the test offline and unprompted.
 */
function isolatedPatState(dir: string, call: string): Record<string, string> {
  const root = path.join(dir, "xdg");
  const xdg = {
    XDG_STATE_HOME: path.join(root, "state"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_CACHE_HOME: path.join(root, "cache"),
  };
  const state = path.join(xdg.XDG_STATE_HOME, "pat");
  fs.mkdirSync(state, { recursive: true });
  const now = JSON.stringify(new Date().toISOString());
  for (const name of ["account-confirmed", "version_report", "pw_recovery_email_check"]) {
    fs.writeFileSync(path.join(state, `.${name}_${call}.json`), now, { mode: 0o600 });
  }
  const expires = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
  fs.writeFileSync(
    path.join(state, `.cached_account_check_${call}.json`),
    JSON.stringify({ Expires: expires, AccountExists: true }),
    { mode: 0o600 },
  );
  return xdg;
}

async function startPat(dir: string, call: string, mode: Mode, xaraPort: number, listen: boolean): Promise<PatApiClient> {
  const configPath = path.join(dir, "config.json");
  fs.mkdirSync(dir, { recursive: true });
  const vara = { addr: `127.0.0.1:${xaraPort}`, rig: "", ptt_ctrl: false };
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      mycall: call,
      secure_login_password: "",
      locator: "FN42",
      listen: listen ? [mode.transport] : [],
      version_reporting_disabled: true,
      // Accept every inbound message without prompting (Pat's default, stated outright).
      auto_download_size_limit: -1,
      varahf: { ...vara, bandwidth: 2300 },
      varafm: vara,
    }),
  );
  const xdg = isolatedPatState(dir, call);
  const token = randomBytes(16).toString("hex");
  const pat = new IsolatedPat(xdg, {
    resourcesBinDir: BIN_DIR,
    configPath,
    mailboxDir: path.join(dir, "mailbox"),
    prehooksDir: path.join(dir, "prehooks"),
    logPath: path.join(dir, "pat.log"),
    eventLogPath: path.join(dir, "events.log"),
    formsDir: path.join(dir, "forms"),
    apiToken: token,
    createLogStream: () => fs.createWriteStream(path.join(dir, "pat.out")),
  });
  cleanups.push(() => pat.stop());
  await pat.start(15_000);
  return new PatApiClient(pat.httpPort, token);
}

async function startPair(mode: Mode) {
  const dir = workDir();
  const air = await AirLink.start({ dir: path.join(dir, "s"), stations: ["a", "b"], tapDir: path.join(dir, "tap") });
  cleanups.push(() => air.stop());
  const portA = await freePortPair();
  const portB = await freePortPair([portA]);
  const [xa, xb] = await Promise.all([
    startXara(CALL_A, mode, air.socketPath("a"), path.join(dir, "xara-a.log"), portA),
    startXara(CALL_B, mode, air.socketPath("b"), path.join(dir, "xara-b.log"), portB),
  ]);
  await air.waitForStations(5000);
  return { dir, air, xa, xb };
}

const count = (text: string, line: string) => text.split("\n").filter((l) => l.trimEnd().endsWith(`< ${line}`)).length;

async function until<T>(what: string, timeoutMs: number, probe: () => Promise<T | null | undefined | false>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await probe();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("XARA loopback over WL2GO's AirLink", { skip: !ENABLED && "set WL2GO_LOOPBACK=1 to run (needs build:pat and build:xara)" }, () => {
  for (const mode of MODES) {
    it(`delivers a Winlink message peer to peer over ${mode.name}`, { timeout: 300_000 }, async () => {
      assert.ok(fs.existsSync(XARA), `no xara binary at ${XARA}: run npm run build:xara`);
      const { dir, air, xa, xb } = await startPair(mode);
      const patA = await startPat(path.join(dir, "pat-a"), CALL_A, mode, xa.port, false);
      const patB = await startPat(path.join(dir, "pat-b"), CALL_B, mode, xb.port, true);
      const lightsA = watch(xa);
      await until("A's status stream", 10_000, async () => lightsA.statuses.length > 0);

      const subject = `loopback ${mode.name} ${randomBytes(4).toString("hex")}`;
      const body = `Sent over WL2GO's AirLink.\n${randomBytes(600).toString("base64")}\n`;
      await patA.postMessage({ to: CALL_B, cc: "", subject, body, p2ponly: "true", date: new Date().toISOString() });

      // Pat's connect resolves when the whole session, including disconnect, is over.
      const result = await patA.connect(mode.url);
      assert.ok(result, "connect returned nothing");

      type Listed = { MID: string; Subject: string };
      const got = await until("the message in B's inbox", 30_000, async () =>
        ((await patB.getMailbox("in")) as Listed[]).find((m) => m.Subject === subject),
      );
      const full = (await patB.getMessage("in", got.MID)) as { Body: string; From: { Addr: string } };
      assert.equal(full.Body.replace(/\r\n/g, "\n"), body, "body must arrive intact");
      const sentA = (await patA.getMailbox("sent")) as Listed[];
      assert.ok(sentA.some((m) => m.Subject === subject), "A should file the message as sent");

      // Every key-up was matched by a key-down, on both modems. Pat returns once
      // its side is done; the far modem may still be sending its last frame.
      for (const [who, x] of [["A", xa], ["B", xb]] as const) {
        await until(`${who} to report DISCONNECTED`, 30_000, async () => count(x.log(), "DISCONNECTED") > 0);
        await until(`${who} to unkey`, 10_000, async () => count(x.log(), "PTT OFF") >= count(x.log(), "PTT ON"));
        const on = count(x.log(), "PTT ON");
        assert.ok(on > 0, `${who} never keyed`);
        assert.equal(count(x.log(), "PTT OFF"), on, `${who} PTT ON/OFF unbalanced`);
      }
      // The status bar, as WL2GO would have driven it from A's telemetry: TX
      // lit and put out again, frames decoded, and nothing left lit after.
      await until("A's lights to settle", 5000, async () => lightsA.changes.at(-1)?.transmitting === false);
      assert.ok(lightsA.changes.some((c) => c.transmitting), "TX light never lit");
      assert.ok(lightsA.changes.some((c) => c.rx === "good"), "RX light never showed a good decode");
      assert.ok(lightsA.statuses.some((st) => st.state !== "Listen"), "telemetry never left Listen");
      console.log(`${mode.name}: ${lightsA.changes.length} light changes, stages ${JSON.stringify(lightsA.stages)}`);
      const s = air.stats;
      console.log(`${mode.name}: ${s.ticks} blocks clocked, late ${JSON.stringify(s.late)}, resyncs ${s.resyncs}`);
    });
  }

  it("reports a busy channel on the command port and the telemetry stream, then clear", { timeout: 60_000 }, async () => {
    const { air, xa } = await startPair(MODES[0]!);
    // The channel check's source: telemetry, with the command port also open,
    // as it would be once Pat attaches.
    const lights = watch(xa);
    const cmd = net.connect(xa.port, "127.0.0.1");
    cleanups.push(() => void cmd.destroy());
    let heard = "";
    cmd.on("data", (b: Buffer) => (heard += b.toString()));
    await new Promise((r) => cmd.once("connect", r));
    await until("the initial BUSY state", 5000, async () => heard.includes("BUSY OFF"));
    heard = "";
    // A tone where VARA HF sits in the passband.
    air.inject("a", toneBurst(1500, 3000, -12));
    await until("BUSY ON while the tone plays", 10_000, async () => heard.includes("BUSY ON"));
    await until("BUSY OFF after it stops", 20_000, async () => heard.lastIndexOf("BUSY OFF") > heard.lastIndexOf("BUSY ON"));
    assert.ok(lights.statuses.some((st) => st.busy), "telemetry never reported busy");
    assert.equal(lights.statuses.at(-1)?.busy, false, "telemetry still busy after the tone");
    assert.ok(lights.changes.some((c) => c.rx === "receiving"), "RX light never showed the signal");
  });
});
