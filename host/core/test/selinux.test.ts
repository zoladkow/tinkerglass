// A connected platform's own values only: never this build's target's address or signature
// against a different board (host/core/src/contract.ts firmwareInfo's "other" branch).
import assert from "node:assert/strict";
import { test } from "node:test";
import { device as contract, firmwareInfo } from "../src/contract.ts";
import { devmemScript } from "../src/selinux.ts";

test("this build's own platform keeps its real SELinux values", () => {
  const fw = firmwareInfo("01.00.1600", contract.platform);
  assert.equal(fw.otherPlatform, undefined);
  assert.deepEqual(fw.selinuxState, ["0x17b6648", "0x17e6888"]);
  assert.deepEqual(fw.selinuxSignature, ["0x01000100", "0x01000000"]);
  assert.equal(fw.adbCmdId, 100);
  assert.match(devmemScript(fw), /0x17b6648 0x17e6888/);
});

test("a known second platform with nothing verified gets its own (empty) values, not the target's", () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  // this build's target is zv902: zv300 is still "other" (warn and ask), holding a contract for it
  // only changes which values answer for it, from nothing assumed to its own (here, still empty)
  assert.equal(fw.otherPlatform, "zv300");
  assert.deepEqual(fw.selinuxState, []);
  assert.deepEqual(fw.selinuxSignature, []);
  assert.equal(fw.adbCmdId, null);
  // the for-loop has no addresses to try: it runs zero times on a real shell, never touching memory
  assert.doesNotMatch(devmemScript(fw), /0x17b6648|0x17e6888/);
  assert.match(devmemScript(fw), /^for A in ; do/);   // addrs is "": the loop iterates zero times on a real shell
});

test("an unrecognized platform gets nothing assumed either: not this build's target's values", () => {
  const fw = firmwareInfo("01.00.1600", "zv000");
  assert.equal(fw.otherPlatform, "zv000");
  assert.deepEqual(fw.selinuxState, []);
  assert.deepEqual(fw.selinuxSignature, []);
  assert.equal(fw.adbCmdId, null);
  assert.equal(fw.scanCmdIds.length, 0);
});
