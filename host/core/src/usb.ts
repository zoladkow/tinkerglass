/// <reference types="w3c-web-usb" />
// Enable root ADB over USB with DJI's own DUML command (ported from toolya's
// WebUSB client). Works with navigator.usb in the browser and with the `usb`
// package's WebUSB implementation in Node. Sends the firmware's known cmd_id
// only; the 0x60–0x6F scan of unknown commands needs allowScan (Developer mode).
import { device as contract, firmware, firmwareInfo, type FirmwareInfo } from "./contract.ts";
import { enablePlan, parseHandshake, type DumlPort } from "./duml.ts";
import { sleep } from "./device.ts";

export interface EnableResult {
  alreadyEnabled: boolean;
  firmware: FirmwareInfo;
  deviceName?: string | null;
  /** the `id=` the handshake reported (a platform code such as zv902), when it answered */
  deviceId?: string;
  /** The picked unit's USB serial string, to look for it again after the switch (not proof of identity: it may
   * be the same on every unit of a model).
   * In memory only: never log it or put it in a result that is printed (see withoutSerial). */
  serial?: string;
  cmdId?: number;
}

/** The result without the unit's serial, for output. */
export function withoutSerial({ serial: _serial, ...rest }: EnableResult): Omit<EnableResult, "serial"> {
  return rest;
}

/** What the handshake says the device is, against the platform this build targets. */
export interface DeviceIdentity {
  /** `id=` from the handshake, if it gave one */
  reported?: string;
  expected: string;
  verdict: "match" | "mismatch" | "unknown";
}

const SHOWN_MAX = 64;
/** Device-supplied text as it is shown (log, prompt, result): bounded. Never compare this, only show it. */
const shown = (s: string) => (s.length > SHOWN_MAX ? `${s.slice(0, SHOWN_MAX - 3)}...` : s);

/** `unknown` (no id, or nothing readable) is never a reason to stop: the id of a real unit is only
 * known where someone has read it, so only an id that is present and different counts. */
export function checkIdentity(reported: string | undefined, expected: string = contract.platform): DeviceIdentity {
  const id = reported?.trim();
  if (!id) return { expected, verdict: "unknown" };
  return { reported: shown(id), expected, verdict: id === expected ? "match" : "mismatch" };
}

export interface EnableOpts {
  log: (s: string) => void;
  /** Pick the device (default: requestDevice with DJI's vendor id). */
  pick?: () => Promise<USBDevice>;
  /** Called after the handshake; return false to stop before enabling. */
  confirmFirmware: (fw: FirmwareInfo) => Promise<boolean>;
  /** Called after the handshake, before the firmware question, when the device reports another
   * platform than this build targets; return false to stop. Without it such a device is refused. */
  confirmDevice?: (id: DeviceIdentity) => Promise<boolean>;
  allowScan?: boolean;
}

export class UsbClaimError extends Error {
  readonly reason?: string;
  constructor(reason?: string) {
    super(`could not claim the goggles' DUML USB interface${reason ? ` (${reason})` : ""} — on Windows Interface 4 needs WinUSB (Zadig), on Linux check the udev rule for 2ca3, or close other programs using the goggles`);
    this.name = "UsbClaimError";
    this.reason = reason;
  }
}

export class DeviceMismatchError extends Error {
  readonly identity: DeviceIdentity;
  constructor(identity: DeviceIdentity) {
    super(`this device reports platform "${identity.reported}", not the "${identity.expected}" this build targets; stopped before enabling ADB`);
    this.name = "DeviceMismatchError";
    this.identity = identity;
  }
}

/** Continuing past a device mismatch (`confirmDevice`) only means the handshake is read; it is
 * never read as "send this build's own command to whatever answered". Nothing is sent here: not
 * even the mismatched platform's own command, because none is known to be safe to send to it. */
export class NoKnownActivationError extends Error {
  constructor(platform: string | undefined) {
    super(platform
      ? `no DUML command to enable ADB is verified for platform "${platform}": nothing was sent`
      : "no DUML command to enable ADB is verified: nothing was sent");
    this.name = "NoKnownActivationError";
  }
}

type Pipe = { iface: number; epOut: number; epIn: number };

export function adbInterfacePresent(d: USBDevice): boolean {
  for (const intf of d.configuration?.interfaces ?? [])
    for (const alt of intf.alternates)
      if (alt.interfaceClass === 0xff && alt.interfaceSubclass === 0x42 && alt.interfaceProtocol === 0x01) return true;
  return false;
}

/** The DUML pipes to try. A port's interface number comes first, with the endpoints that interface
 * actually has: the endpoint numbers depend on the USB mode (stock and tinkerglass mode:
 * 0x04/0x85 on interface 4; DJI's ADB mode and older tinkerglass layouts differ). Then the
 * port's endpoint numbers wherever they are. */
export function resolvePipes(d: USBDevice, ports: DumlPort[]): Pipe[] {
  const pipes: Pipe[] = [];
  const add = (p: Pipe) => { if (!pipes.some((q) => q.iface === p.iface)) pipes.push(p); };
  const bulk = (alt: USBAlternateInterface, dir: USBDirection) => alt.endpoints.find((e) => e.direction === dir && e.type === "bulk")?.endpointNumber;
  for (const p of ports) {
    const intf = d.configuration?.interfaces.find((i) => i.interfaceNumber === p.iface);
    const alt = intf?.alternates[0];
    const o = alt && bulk(alt, "out"), i = alt && bulk(alt, "in");
    if (alt?.interfaceClass === 0xff && o !== undefined && i !== undefined) { add({ iface: p.iface, epOut: o, epIn: i }); continue; }
    let found: Pipe | undefined;
    outer: for (const x of d.configuration?.interfaces ?? [])
      for (const a of x.alternates) {
        const outs = a.endpoints.filter((e) => e.direction === "out").map((e) => e.endpointNumber);
        const ins = a.endpoints.filter((e) => e.direction === "in").map((e) => e.endpointNumber);
        if (outs.includes(p.epOut) && ins.includes(p.epIn)) { found = { iface: x.interfaceNumber, epOut: p.epOut, epIn: p.epIn }; break outer; }
      }
    add(found ?? { iface: p.iface, epOut: p.epOut, epIn: p.epIn });
  }
  return pipes;
}

async function handshake(d: USBDevice, pipe: Pipe, packets: Uint8Array[], initCount: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let done = false;
  let reading = true;
  const seen = () => new TextDecoder("latin1").decode(concat(chunks)).includes("</dji>");
  const reader = (async () => {
    while (reading) {
      try {
        const r = await d.transferIn(pipe.epIn, 1024);
        if (r.data?.byteLength) {
          chunks.push(new Uint8Array(r.data.buffer.slice(r.data.byteOffset, r.data.byteOffset + r.data.byteLength)));
          if (seen()) { done = true; reading = false; }
        }
      } catch { break; }
    }
  })();
  for (let i = 0; i < packets.length && !done; i++) {
    try { await d.transferOut(pipe.epOut, packets[i] as BufferSource); } catch { break; }
    await sleep(i < initCount ? 50 : 60);
  }
  for (let i = 0; i < 20 && !done; i++) await sleep(50);
  reading = false;
  void reader;
  return concat(chunks);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Send packets until the device disconnects (= switched to ADB). */
async function sendUntilGone(usb: USB, d: USBDevice, pipe: Pipe, pkts: Uint8Array[], waitMs: number): Promise<number | null> {
  let gone = false;
  const onDisc = (e: USBConnectionEvent) => { if (e.device === d) gone = true; };
  usb.addEventListener("disconnect", onDisc);
  try {
    await sleep(200);
    for (const pkt of pkts) {
      try { await d.transferOut(pipe.epOut, pkt as BufferSource); } catch { return pkt[10]; }
      const end = Date.now() + (pkts.length === 1 ? waitMs : 200);
      while (!gone && Date.now() < end) await sleep(100);
      if (gone) return pkt[10];
    }
    return null;
  } finally {
    usb.removeEventListener("disconnect", onDisc);
  }
}

export async function enableAdb(usb: USB, opts: EnableOpts): Promise<EnableResult> {
  const { log } = opts;
  const d = opts.pick ? await opts.pick() : await usb.requestDevice({ filters: [{ vendorId: contract.usb.vid }] });
  log(`opening ${d.productName || "goggles"}…`);
  await d.open();
  if (d.configuration === null) await d.selectConfiguration(1);
  if (adbInterfacePresent(d)) {
    try { await d.close(); } catch { /* ignore */ }
    log("ADB is already enabled");
    return { alreadyEnabled: true, firmware: firmwareInfo(null), deviceName: d.productName, serial: d.serialNumber ?? undefined };
  }

  const probe = enablePlan(firmware.adb_cmd_id, []);
  let live: Pipe | undefined;
  let fwVersion: string | undefined;
  let deviceId: string | undefined;
  let claimed = 0;
  let claimErr: string | undefined;
  for (const pipe of resolvePipes(d, probe.ports)) {
    try { await d.claimInterface(pipe.iface); } catch (e) {
      claimErr ??= e instanceof Error ? e.message : String(e);
      continue;
    }
    claimed++;
    log("handshake…");
    const hs = parseHandshake(await handshake(d, pipe, probe.handshake, probe.initCount));
    fwVersion ??= hs.firmware;
    // the id counts only from the reply that was accepted: a partial answer on an interface that is then dropped says nothing
    if (hs.ok) { live = pipe; deviceId = hs.device; break; }
    try { await d.releaseInterface(pipe.iface); } catch { /* ignore */ }
  }
  if (!live) {
    try { await d.close(); } catch { /* ignore */ }
    if (claimed === 0) throw new UsbClaimError(claimErr);
    throw new Error("the goggles did not answer on any DUML interface — check the cable and that they are switched on");
  }
  log(deviceId ? `device reports id "${shown(deviceId)}"` : "device did not report an id");
  const ident = checkIdentity(deviceId);
  if (ident.verdict === "mismatch") {
    // a write to a device that left during the question would read as "switched" (sendUntilGone)
    let gone = false;
    const onGone = (e: USBConnectionEvent) => { if (e.device === d) gone = true; };
    usb.addEventListener("disconnect", onGone);
    let ok = false;
    try { ok = (await opts.confirmDevice?.(ident)) ?? false; } finally { usb.removeEventListener("disconnect", onGone); }
    if (gone || !ok) {
      try { await d.close(); } catch { /* ignore */ }
      if (gone) throw new Error("the device was disconnected while waiting for the answer; connect it again");
      throw new DeviceMismatchError(ident);
    }
  }
  // no real version string is this long: an overlong one is no version, not a clipped one
  const fw = firmwareInfo(fwVersion && fwVersion.length <= SHOWN_MAX ? fwVersion : null, deviceId);
  log(`firmware ${fw.version ?? "unknown"} (${fw.status})`);
  if (!(await opts.confirmFirmware(fw))) {
    try { await d.close(); } catch { /* ignore */ }
    throw new Error("stopped before enabling ADB");
  }

  if (fw.adbCmdId === null) {
    try { await d.close(); } catch { /* ignore */ }
    throw new NoKnownActivationError(fw.otherPlatform);
  }
  const plan = enablePlan(fw.adbCmdId, opts.allowScan ? fw.scanCmdIds : []);
  log(`enabling ADB (cmd_id 0x${fw.adbCmdId.toString(16)})…`);
  let cmdId = await sendUntilGone(usb, d, live, [plan.enable], 5000);
  if (cmdId === null && opts.allowScan && plan.candidates.length) {
    log("no switch; scanning other cmd_ids (Developer mode)…");
    cmdId = await sendUntilGone(usb, d, live, plan.candidates, 0);
  }
  try { await d.close(); } catch { /* re-enumerating */ }
  if (cmdId === null) throw new Error("the goggles did not switch to ADB");
  log(`ADB enabled (cmd_id 0x${cmdId.toString(16)}); the goggles reconnect in about 5 s`);
  return { alreadyEnabled: false, firmware: fw, deviceName: d.productName, deviceId: deviceId === undefined ? undefined : shown(deviceId), serial: d.serialNumber ?? undefined, cmdId };
}
