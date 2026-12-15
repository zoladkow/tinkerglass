import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { device } from "../../core/src/contract.ts";
import "../src/commands.ts";
import { chooseTransport } from "../src/adb.ts";
import { commands } from "../src/registry.ts";

test("tg adb --serial opens only the matching DJI USB device, never a fallback", async () => {
  const fake = `export class WebUSB {
    async getDevices() {
      return [[${device.usb.vid}, "other"], [${device.usb.vid}, "chosen"], [0, "missing"]].map(([vendorId, serialNumber]) => ({
        vendorId, serialNumber, productName: "Goggles", async open() { throw Error("opened " + serialNumber); }
      }));
    }
  }`;
  const hook = registerHooks({ resolve(specifier, context, next) {
    return specifier === "usb" ? { url: `data:text/javascript,${encodeURIComponent(fake)}`, shortCircuit: true }
      : next(specifier, context);
  } });
  try {
    const adb = async (serial: string) => commands.adb.run({ cmd: "adb", pos: [], json: false,
      flags: new Map([["serial", serial]]) }, () => {});
    await assert.rejects(adb("chosen"), { message: "opened chosen" });
    await assert.rejects(adb("missing"), /no DJI USB device matches/);
  } finally {
    hook.deregister();
  }
});

test("tg adb --accept-untested takes no value and is refused before USB is opened", async () => {
  const fake = `export class WebUSB { async getDevices() { throw Error("USB reached"); } }`;
  const hook = registerHooks({ resolve(specifier, context, next) {
    return specifier === "usb" ? { url: `data:text/javascript,${encodeURIComponent(fake)}`, shortCircuit: true }
      : next(specifier, context);
  } });
  try {
    await assert.rejects(commands.adb.run({ cmd: "adb", pos: [], json: false, flags: new Map([["accept-untested", "false"]]) }, () => {}),
      { message: "--accept-untested takes no value" });
  } finally {
    hook.deregister();
  }
});

test("transport choice: a wanted serial wins among several, an absent one fails closed, no selector stays strict", () => {
  const on = (...s: string[]) => s.map((serial) => ({ serial, state: "device" }));
  assert.equal(chooseTransport(on("unit-a", "unit-b"), "unit-b"), "unit-b");
  assert.throws(() => chooseTransport(on("unit-a"), "unit-b"), /device unit-b not connected/);
  assert.throws(() => chooseTransport([{ serial: "unit-b", state: "offline" }, ...on("unit-a")], "unit-b"), /not connected/);
  assert.throws(() => chooseTransport(on("unit-a", "unit-b")), /several ADB devices/);
  assert.throws(() => chooseTransport([]), /no ADB device/);
  assert.equal(chooseTransport(on("unit-a")), "unit-a");
});
