/// <reference types="w3c-web-usb" />
// The DUML pipe follows interface 4's own endpoints in every USB mode; the device identity is
// checked after the handshake and before anything is enabled.
import assert from "node:assert/strict";
import { test } from "node:test";
import { enablePlan, frame } from "../src/duml.ts";
import { device as contract, firmware } from "../src/contract.ts";
import { checkIdentity, DeviceMismatchError, enableAdb, resolvePipes } from "../src/usb.ts";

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
});

/** A device that answers the handshake with `xml` on interface 4 and records what is written. */
function enableRig(xml: string) {
  const written: Uint8Array[] = [];
  const listeners: ((e: { device: unknown }) => void)[] = [];
  const hdr = [0x1b, 0x2a, 0x10, 0x27, 0x80, 0x00, 0x01];
  const reply = frame([...hdr, ...new TextEncoder().encode(xml)]);
  let reads = 0, closed = false;
  const dev = Object.assign(fakeDevice([bulkIf(4, 4, 5)]), {
    productName: "test device",
    async open() {}, async close() { closed = true; }, async selectConfiguration() {},
    async claimInterface() {}, async releaseInterface() {},
    async transferOut(_ep: number, data: Uint8Array) {
      written.push(Uint8Array.from(data));
      if (data[9] === 0x07) for (const l of listeners) l({ device: dev });   // the enable packet: the goggles re-enumerate
      return { status: "ok" };
    },
    async transferIn() {
      if (reads++ === 0) return { status: "ok", data: new DataView(reply.buffer, reply.byteOffset, reply.byteLength) };
      return new Promise(() => {});
    },
  });
  const usb = {
    addEventListener: (_t: string, l: (e: { device: unknown }) => void) => { listeners.push(l); },
    removeEventListener: () => {},
  } as unknown as USB;
  const enableSent = () => written.some((p) => p[9] === 0x07);
  return { dev: dev as unknown as USBDevice, usb, enableSent, closed: () => closed };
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

test("an accepted mismatch goes on and reports the id", async () => {
  const r = enableRig(xmlWith("zv000"));
  const res = await enableAdb(r.usb, { log: () => {}, pick: async () => r.dev, confirmDevice: async () => true, confirmFirmware: async () => true });
  assert.equal(r.enableSent(), true);
  assert.equal(res.deviceId, "zv000");
});

test("the expected platform and a missing id are not asked about", async () => {
  for (const id of [contract.platform, null]) {
    const r = enableRig(xmlWith(id));
    const res = await enableAdb(r.usb, {
      log: () => {}, pick: async () => r.dev,
      confirmDevice: async () => { assert.fail("must not ask"); },
      confirmFirmware: async () => true,
    });
    assert.equal(r.enableSent(), true);
    assert.equal(res.deviceId, id ?? undefined);
  }
});
