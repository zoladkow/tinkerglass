/// <reference types="w3c-web-usb" />
// The DUML pipe follows interface 4's own endpoints in every USB mode; the device identity is
// checked after the handshake and before anything is enabled.
import assert from "node:assert/strict";
import { test } from "node:test";
import { enablePlan, frame } from "../src/duml.ts";
import { adoptedFirmware, device as contract, firmware, firmwareInfo } from "../src/contract.ts";
import { checkIdentity, DeviceMismatchError, enableAdb, NoKnownActivationError, resolvePipes, withoutSerial } from "../src/usb.ts";

type If = { n: number; cls: [number, number, number]; eps: [number, "in" | "out"][] };
function fakeDevice(ifs: If[]): USBDevice {
  const interfaces = ifs.map((i) => ({
    interfaceNumber: i.n,
    alternates: [{
      interfaceClass: i.cls[0], interfaceSubclass: i.cls[1], interfaceProtocol: i.cls[2],
      endpoints: i.eps.map(([endpointNumber, direction]) => ({ endpointNumber, direction, type: "bulk" })),
    }],
  }));
  return { configuration: { interfaces } } as unknown as USBDevice;
}
const bulkIf = (n: number, out: number, inp: number, cls: [number, number, number] = [0xff, 0x43, 1]): If =>
  ({ n, cls, eps: [[out, "out"], [inp, "in"]] });
const ports = enablePlan(firmware.adb_cmd_id, []).ports;

test("stock mode: interface 4 with endpoints 4 OUT / 5 IN", () => {
  // rndis 0-1, mass storage 2, DJI bulk 3-7 (as read from the goggles)
  const d = fakeDevice([
    { n: 0, cls: [0xe0, 1, 3], eps: [[2, "in"]] }, { n: 1, cls: [0x0a, 0, 0], eps: [[1, "in"], [1, "out"]] },
    { n: 2, cls: [8, 6, 0x50], eps: [[3, "in"], [2, "out"]] },
    bulkIf(3, 3, 4), bulkIf(4, 4, 5), bulkIf(5, 5, 6), bulkIf(6, 6, 7), bulkIf(7, 7, 8),
  ]);
  assert.deepEqual(resolvePipes(d, ports)[0], { iface: 4, epOut: 4, epIn: 5 });
});

test("tinkerglass mode: interface 4 with endpoints 4 OUT / 5 IN, as in stock", () => {
  // rndis 0-1, mass storage 2, DJI bulk 3, DUML 4, placeholders 5-7 without endpoints, ADB 8,
  // control 0 at 9, control 1 at 10, video at 11 (endpoints as read from the goggles)
  const none = (n: number): If => ({ n, cls: [0xff, 0x43, 1], eps: [] });
  const d = fakeDevice([
    { n: 0, cls: [0xe0, 1, 3], eps: [[2, "in"]] }, { n: 1, cls: [0x0a, 0, 0], eps: [[1, "in"], [1, "out"]] },
    { n: 2, cls: [8, 6, 0x50], eps: [[3, "in"], [2, "out"]] },
    bulkIf(3, 3, 4), bulkIf(4, 4, 5), none(5), none(6), none(7),
    bulkIf(8, 5, 6, [0xff, 0x42, 1]), bulkIf(9, 6, 7, [0xff, 0x54, 1]), bulkIf(10, 7, 8, [0xff, 0x54, 2]),
    bulkIf(11, 8, 9, [0xff, 0x54, 3]),
  ]);
  assert.deepEqual(resolvePipes(d, ports)[0], { iface: 4, epOut: 4, epIn: 5 });
});

test("an older tinkerglass layout: interface 4 keeps DUML but its endpoints move to 5 / 5", () => {
  // control 0, control 1, mass storage, DJI bulk 3-7, ADB 8, video 9 (as enumerated on Windows)
  const d = fakeDevice([
    bulkIf(0, 1, 1, [0xff, 0x54, 1]), bulkIf(1, 2, 2, [0xff, 0x54, 2]),
    { n: 2, cls: [8, 6, 0x50], eps: [[3, "in"], [3, "out"]] },
    bulkIf(3, 4, 4), bulkIf(4, 5, 5), bulkIf(5, 6, 6), bulkIf(6, 7, 7), bulkIf(7, 8, 8),
    bulkIf(8, 9, 9, [0xff, 0x42, 1]), bulkIf(9, 10, 10, [0xff, 0x54, 3]),
  ]);
  assert.deepEqual(resolvePipes(d, ports)[0], { iface: 4, epOut: 5, epIn: 5 });
});

test("identity: only an id that is present and different counts", () => {
  assert.equal(checkIdentity(contract.platform).verdict, "match");
  assert.equal(checkIdentity(` ${contract.platform} `).verdict, "match");
  assert.equal(checkIdentity("zv000").verdict, "mismatch");
  assert.equal(checkIdentity("zv000").reported, "zv000");
  // unreadable or odd ids are never a reason to stop, nor a match
  for (const odd of [undefined, "", "   "]) assert.equal(checkIdentity(odd).verdict, "unknown");
  assert.equal(checkIdentity(contract.platform.toUpperCase()).verdict, "mismatch");
  // a long id is never clipped into a match; only what is shown is bounded
  const long = checkIdentity(`${contract.platform}${" ".repeat(100)}x`);
  assert.equal(long.verdict, "mismatch");
  assert.ok((long.reported ?? "").length <= 64);
});

test("an overlong id and an overlong firmware string are neither a match nor a real version", async () => {
  const r = enableRig(`<dji><device id="${contract.platform}${" ".repeat(100)}x" formal="01.00.1600${" ".repeat(100)}x"/></dji>`);
  let asked: string | undefined;
  let fwSeen: ReturnType<typeof firmwareInfo> | undefined;
  // the overlong id is no real id: it is "other" (not the exact expected platform), and not one
  // we hold a contract for, so nothing is known to send it either
  await assert.rejects(
    enableAdb(r.usb, { log: () => {}, pick: async () => r.dev, confirmDevice: async (id) => { asked = id.reported; return true; },
      confirmFirmware: async (fw) => { fwSeen = fw; assert.equal(fw.version, null); assert.equal(fw.status, "unknown"); return true; } }),
    NoKnownActivationError,
  );
  assert.ok(asked !== undefined && asked.length <= 64);
  assert.ok((fwSeen?.otherPlatform ?? "").length <= 64);
});

/** A device that answers the handshake with `xml` on interface 4 and records what is written. */
function enableRig(xml: string, partialFirst?: string) {
  const written: Uint8Array[] = [];
  const listeners: ((e: { device: unknown }) => void)[] = [];
  const hdr = [0x1b, 0x2a, 0x10, 0x27, 0x80, 0x00, 0x01];
  const replyOf = (x: string) => frame([...hdr, ...new TextEncoder().encode(x)]);
  // with `partialFirst`, interface 4 answers that (no </dji>) and the accepted answer comes on interface 1
  const replies = new Map<number, Uint8Array>(partialFirst === undefined ? [[5, replyOf(xml)]] : [[5, replyOf(partialFirst)], [1, replyOf(xml)]]);
  const read = new Set<number>();
  let closed = false;
  const dev = Object.assign(fakeDevice(partialFirst === undefined ? [bulkIf(4, 4, 5)] : [bulkIf(4, 4, 5), bulkIf(1, 1, 1)]), {
    productName: "test device", serialNumber: "unit-1",   // made up
    async open() {}, async close() { closed = true; }, async selectConfiguration() {},
    async claimInterface() {}, async releaseInterface() {},
    async transferOut(_ep: number, data: Uint8Array) {
      written.push(Uint8Array.from(data));
      if (data[9] === 0x07) for (const l of listeners) l({ device: dev });   // the enable packet: the goggles re-enumerate
      return { status: "ok" };
    },
    async transferIn(ep: number) {
      const reply = replies.get(ep);
      if (reply && !read.has(ep)) { read.add(ep); return { status: "ok", data: new DataView(reply.buffer, reply.byteOffset, reply.byteLength) }; }
      return new Promise(() => {});
    },
  });
  const usb = {
    addEventListener: (_t: string, l: (e: { device: unknown }) => void) => { listeners.push(l); },
    removeEventListener: () => {},
  } as unknown as USB;
  const enableSent = () => written.some((p) => p[9] === 0x07);
  const disconnect = () => { for (const l of listeners) l({ device: dev }); };
  return { dev: dev as unknown as USBDevice, usb, enableSent, closed: () => closed, disconnect };
}
const xmlWith = (id: string | null) => `<dji><device${id === null ? "" : ` id="${id}"`} formal="01.00.1600"/></dji>`;

test("a device reporting another platform is refused before the enable packet", async () => {
  const r = enableRig(xmlWith("zv000"));
  let asked = 0, fwAsked = 0;
  await assert.rejects(
    enableAdb(r.usb, {
      log: () => {}, pick: async () => r.dev,
      confirmDevice: async (id) => { asked++; assert.equal(id.reported, "zv000"); assert.equal(id.expected, contract.platform); return false; },
      confirmFirmware: async () => { fwAsked++; return true; },
    }),
    DeviceMismatchError,
  );
  assert.equal(asked, 1);
  assert.equal(fwAsked, 0);
  assert.equal(r.enableSent(), false);
  assert.equal(r.closed(), true);
});

test("without a confirmDevice hook a mismatch is refused", async () => {
  const r = enableRig(xmlWith("zv000"));
  await assert.rejects(enableAdb(r.usb, { log: () => {}, pick: async () => r.dev, confirmFirmware: async () => true }), DeviceMismatchError);
  assert.equal(r.enableSent(), false);
});

test("an accepted mismatch reads the firmware but sends nothing: no command is known for an unrecognized platform", async () => {
  const r = enableRig(xmlWith("zv000"));
  let fwSeen: string | undefined;
  await assert.rejects(
    enableAdb(r.usb, { log: () => {}, pick: async () => r.dev, confirmDevice: async () => true, confirmFirmware: async (fw) => { fwSeen = fw.status; return true; } }),
    NoKnownActivationError,
  );
  assert.equal(fwSeen, "untested");
  assert.equal(r.enableSent(), false);
  assert.equal(r.closed(), true);
});

test("the expected platform and a missing id are not asked about", async () => {
  for (const id of [contract.platform, null]) {
    const r = enableRig(xmlWith(id));
    const lines: string[] = [];
    const res = await enableAdb(r.usb, {
      log: (s) => lines.push(s), pick: async () => r.dev,
      confirmDevice: async () => { assert.fail("must not ask"); },
      confirmFirmware: async () => true,
    });
    assert.equal(r.enableSent(), true);
    assert.equal(res.deviceId, id ?? undefined);
    // a missing id is said, not skipped
    assert.ok(lines.some((l) => l === (id ? `device reports id "${id}"` : "device did not report an id")), lines.join("|"));
    // the picked unit's serial is returned for binding the next step, and left out of what is printed
    assert.equal(res.serial, "unit-1");
    assert.equal("serial" in withoutSerial(res), false);
    assert.doesNotMatch(JSON.stringify(withoutSerial(res)), /unit-1/);
  }
});

test("the id counts only from the accepted reply, not from an earlier partial one", async () => {
  const partial = (id: string) => `<dji><device id="${id}" formal="01.00.1600"`;   // no </dji>: rejected
  // a partial answer claiming the expected platform must not hide the accepted answer's mismatch
  const a = enableRig(xmlWith("zv000"), partial(contract.platform));
  let asked: string | undefined;
  await assert.rejects(
    enableAdb(a.usb, { log: () => {}, pick: async () => a.dev, confirmDevice: async (id) => { asked = id.reported; return true; }, confirmFirmware: async () => true }),
    NoKnownActivationError,   // "zv000" is not the expected platform: nothing is known to send it
  );
  assert.equal(asked, "zv000");
  // and a partial mismatch must not ask when the accepted answer matches
  const b = enableRig(xmlWith(contract.platform), partial("zv000"));
  await enableAdb(b.usb, { log: () => {}, pick: async () => b.dev, confirmDevice: async () => { assert.fail("must not ask"); }, confirmFirmware: async () => true });
  assert.equal(b.enableSent(), true);
});

test("a device that leaves while the question is open is not sent the enable packet", async () => {
  const r = enableRig(xmlWith("zv000"));
  await assert.rejects(
    enableAdb(r.usb, { log: () => {}, pick: async () => r.dev, confirmDevice: async () => { r.disconnect(); return true; }, confirmFirmware: async () => true }),
    /disconnected while waiting/,
  );
  assert.equal(r.enableSent(), false);
  assert.equal(r.closed(), true);
});

test("the firmware table says nothing about another platform", async () => {
  assert.equal(firmwareInfo("01.00.1600", contract.platform).status, "supported");
  assert.equal(firmwareInfo("01.00.1600").status, "supported");   // a platform nobody reported
  const other = firmwareInfo("01.00.1600", "zv000");
  assert.deepEqual([other.status, other.bootStart, other.otherPlatform], ["untested", false, "zv000"]);
  // the enable path asks about it as untested, although the version string is the supported one;
  // asking is one thing, sending is another: an unrecognized platform is never sent this build's
  // own command just because the question was answered yes
  {
    const r = enableRig(xmlWith("zv000"));
    let seen: string | undefined;
    await assert.rejects(
      enableAdb(r.usb, { log: () => {}, pick: async () => r.dev, confirmDevice: async () => true, confirmFirmware: async (fw) => { seen = fw.status; return true; } }),
      NoKnownActivationError,
    );
    assert.equal(seen, "untested");
    assert.equal(r.enableSent(), false);
  }
  {
    const r = enableRig(xmlWith(contract.platform));
    let seen: string | undefined;
    await enableAdb(r.usb, { log: () => {}, pick: async () => r.dev, confirmDevice: async () => true, confirmFirmware: async (fw) => { seen = fw.status; return true; } });
    assert.equal(seen, "supported");
  }
});

test("the unit ADB reached decides the firmware; the handshake only fills in what ADB cannot name", () => {
  const none = firmwareInfo(null);
  const supported = firmwareInfo("01.00.1600");
  const older = firmwareInfo("01.00.1500");   // no `build` in the table: ADB cannot name it
  assert.equal(adoptedFirmware(older, none, true).version, "01.00.1500");
  assert.equal(adoptedFirmware(older, none, false).version, null);
  assert.equal(adoptedFirmware(older, supported, true).version, "01.00.1600");
  // ADB would have named a listed build, so a handshake that claimed it was another unit's
  assert.equal(adoptedFirmware(supported, none, true).status, "unknown");
  assert.equal(adoptedFirmware(supported, firmwareInfo("01.00.1600", "zv000"), true).status, "untested");
  assert.equal(adoptedFirmware(firmwareInfo("01.00.1500", "zv000"), none, true).otherPlatform, "zv000");
  assert.equal(adoptedFirmware(firmwareInfo("01.00.1500", "zv000"), none, false).otherPlatform, undefined);
});
