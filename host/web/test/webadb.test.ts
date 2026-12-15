import assert from "node:assert/strict";
import { test } from "node:test";
import { AdbDaemonTransport } from "@yume-chan/adb";
import { AdbDaemonWebUsbDeviceManager } from "@yume-chan/adb-daemon-webusb";
import { AdbGoggles } from "#core/goggles.ts";
import { device as contract } from "#core/contract.ts";
import { HANDSHAKE_MS, WebAdbDevice, pickedUnit } from "../src/lib/webadb.ts";

test("an in-place WebADB reconnect cannot swap the goggles behind revealed settings", async (t) => {
  const opened: string[] = [];
  const usb = (serial: string) => ({ serial, raw: { vendorId: 1, serialNumber: serial }, async connect() { opened.push(serial); } });
  const a = usb("goggles-a"), b = usb("goggles-b"), aBack = usb("goggles-a");
  let granted = [a, b];
  const manager = { async getDevices() { return granted; } };
  const saved = Object.getOwnPropertyDescriptor(AdbDaemonWebUsbDeviceManager, "BROWSER")!;
  Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", { value: manager });
  t.after(() => Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", saved));
  t.mock.method(AdbDaemonTransport, "authenticate", async ({ serial }: { serial: string }) =>
    ({ serial, clientFeatures: [], async close() {} }));
  t.mock.method(WebAdbDevice.prototype, "sh", async function (this: WebAdbDevice, cmd: string) {
    const out = cmd.startsWith("getenforce") ? "Permissive" : cmd.includes("config get ")
      ? JSON.stringify({ ok: true, config: { ap_psk: `fixture-${this.adb.serial}` } }) : "";
    return { code: 0, out };
  });

  const dev = await WebAdbDevice.connect(false);
  const settings = new AdbGoggles(dev);
  assert.equal((await settings.getConfig("network")).ap_psk, "fixture-goggles-a");
  granted = [b, aBack];
  await dev.reconnect();
  assert.equal((await settings.getConfig("network")).ap_psk, "fixture-goggles-a");
  assert.deepEqual(opened, [a.serial, aBack.serial]);
  assert.equal(dev.usb, aBack.raw);
  assert.equal(dev.adb.serial, a.serial);
});

test("an ADB handshake that gets no answer is tried once more on a reset connection, then fails", async (t) => {
  const calls: string[] = [];
  const raw = {
    vendorId: 1, serialNumber: "goggles-a",
    async close() { calls.push("close"); },
    async clearHalt(dir: string) { calls.push(`clearHalt ${dir}`); },
  };
  const connection = { inEndpoint: { endpointNumber: 1 }, outEndpoint: { endpointNumber: 2 } };
  const device = { serial: "goggles-a", raw, async connect() { calls.push("connect"); return connection; } };
  const saved = Object.getOwnPropertyDescriptor(AdbDaemonWebUsbDeviceManager, "BROWSER")!;
  Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", { value: { async getDevices() { return [device]; } } });
  t.after(() => Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", saved));
  t.mock.method(WebAdbDevice.prototype, "sh", async (cmd: string) => ({ code: 0, out: cmd.startsWith("getenforce") ? "Permissive" : "" }));
  t.mock.timers.enable({ apis: ["setTimeout"] });

  let answers = [false, true];
  let asked = 0;
  t.mock.method(AdbDaemonTransport, "authenticate", () => {
    calls.push("CNXN");
    asked++;
    return answers.shift() ? Promise.resolve({ serial: "goggles-a", clientFeatures: [], async close() {} }) : new Promise(() => {});
  });
  const unanswered = async (n: number) => {
    while (asked < n) await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(HANDSHAKE_MS);
  };

  const first = WebAdbDevice.connect(false);
  await unanswered(1);
  await first;
  assert.deepEqual(calls, ["connect", "CNXN", "close", "connect", "clearHalt in", "clearHalt out", "CNXN"]);

  answers = [false, false];
  asked = 0;
  calls.length = 0;
  const second = WebAdbDevice.connect(false);
  await unanswered(1);
  await unanswered(2);
  await assert.rejects(second, /did not answer/);
  assert.equal(calls.at(-1), "close");
});

test("a bound connect adopts the unit that was picked, not another granted device", async (t) => {
  const opened: string[] = [];
  const usb = (serial: string) => ({ serial, raw: { vendorId: 1, serialNumber: serial }, async connect() { opened.push(serial); } });
  const other = usb("unit-other"), picked = usb("unit-picked");
  const saved = Object.getOwnPropertyDescriptor(AdbDaemonWebUsbDeviceManager, "BROWSER")!;
  Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", { value: { async getDevices() { return [other, picked]; } } });
  t.after(() => Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", saved));
  t.mock.method(AdbDaemonTransport, "authenticate", async ({ serial }: { serial: string }) => ({ serial, clientFeatures: [], async close() {} }));
  t.mock.method(WebAdbDevice.prototype, "sh", async (cmd: string) => ({ code: 0, out: cmd.startsWith("getenforce") ? "Permissive" : "" }));

  await assert.rejects(WebAdbDevice.connect(false, { vendorId: 1, serialNumber: "unit-missing" }), /not in ADB mode/);
  assert.deepEqual(opened, []);
  const dev = await WebAdbDevice.connect(false, { vendorId: 1, serialNumber: "unit-picked" });
  assert.equal(dev.adb.serial, "unit-picked");
  assert.deepEqual(opened, ["unit-picked"]);
});

test("pickedUnit binds only when the device advertised a serial", () => {
  assert.equal(pickedUnit(undefined), undefined);
  assert.equal(pickedUnit(""), undefined);
  assert.deepEqual(pickedUnit("unit-1"), { vendorId: contract.usb.vid, serialNumber: "unit-1" });
});

test("a pick click never reuses a grant on its own: the matching unit, else the chooser", async (t) => {
  const opened: string[] = [];
  const usb = (serial: string) => ({ serial, raw: { vendorId: 1, serialNumber: serial }, async connect() { opened.push(serial); } });
  const granted = usb("unit-granted"), chosen = usb("unit-chosen");
  let chooser = 0;
  const saved = Object.getOwnPropertyDescriptor(AdbDaemonWebUsbDeviceManager, "BROWSER")!;
  Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", { value: {
    async getDevices() { return [granted]; },
    async requestDevice() { chooser++; return chosen; },
  } });
  t.after(() => Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", saved));
  t.mock.method(AdbDaemonTransport, "authenticate", async ({ serial }: { serial: string }) => ({ serial, clientFeatures: [], async close() {} }));
  t.mock.method(WebAdbDevice.prototype, "sh", async (cmd: string) => ({ code: 0, out: cmd.startsWith("getenforce") ? "Permissive" : "" }));

  // no expected unit: the chooser, not the first grant
  assert.equal((await WebAdbDevice.connect(true)).adb.serial, "unit-chosen");
  assert.equal(chooser, 1);
  assert.deepEqual(opened, ["unit-chosen"]);
  // an expected unit that is not granted: the chooser again, the unmatched grant stays closed
  opened.length = 0;
  assert.equal((await WebAdbDevice.connect(true, { vendorId: 1, serialNumber: "unit-expected" })).adb.serial, "unit-chosen");
  assert.equal(chooser, 2);
  assert.deepEqual(opened, ["unit-chosen"]);
  // an expected unit that is granted: that one, no chooser
  opened.length = 0;
  assert.equal((await WebAdbDevice.connect(true, { vendorId: 1, serialNumber: "unit-granted" })).adb.serial, "unit-granted");
  assert.equal(chooser, 2);
  assert.deepEqual(opened, ["unit-granted"]);
});
