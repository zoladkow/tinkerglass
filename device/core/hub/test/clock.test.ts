// `tinkerglass_hub --set-clock` and its SDK header against a fake of DJI's message tool, which keeps
// the fake goggles' clock in $TG_ROOT/clock ("UTC_SECONDS ZONE_MIN"). No hub runs in any of these.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { device } from "../../../../host/core/src/contract.ts";
import { linuxC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";
import { buildHostHub } from "../../../runtime/tgd/test/hostbuild.ts";

const { before, describe, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const BIN = tmpDir("clock-bin-");
const HUB = join(BIN, "tinkerglass_hub"), CLIENT = join(BIN, "client");

before(() => {
  buildHostHub(REPO, HUB);
  execFileSync("cc", ["-DTG_HOST", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-I", join(REPO, "device/sdk"),
    "-o", CLIENT, join(REPO, "device/core/hub/test/clock_client.c")], { stdio: "inherit" });
});

const TOOL = `#!/bin/sh
date +%s%3N > "$TG_ROOT/started"
echo "$* preload=$LD_PRELOAD" >> "$TG_ROOT/calls"
for p; do :; done
b() { printf %d "0x$(echo "$p" | cut -c"$1")"; }
[ "$TG_TEST_TOOL" = silent ] && exit 0
[ "$TG_TEST_TOOL" = refuse ] && { printf 'Resp message, len 1\\n e0 \\n'; exit 0; }
year=$(printf %d "0x$(echo "$p" | cut -c3-4)$(echo "$p" | cut -c1-2)")
zone=$(printf %d "0x$(echo "$p" | cut -c17-18)$(echo "$p" | cut -c15-16)"); [ "$zone" -gt 32767 ] && zone=$((zone - 65536))
local=$(date -u -d "$year-$(b 5-6)-$(b 7-8) $(b 9-10):$(b 11-12):$(b 13-14)" +%s)
[ "$TG_TEST_TOOL" = stuck ] || echo "$((local - zone * 60)) $zone" > "$TG_ROOT/clock"
printf 'Resp message, len 1\\n 00 \\n'
`;

function goggles(tool = "ok") {
  const dir = tmpDir("clock-"), path = join(dir, device.clock.tool);
  mkdirSync(dirname(path), { recursive: true });
  for (const d of ["run/hub", "log"]) mkdirSync(join(dir, "data/tinkerglass", d), { recursive: true });
  if (tool !== "none") writeFileSync(path, TOOL, { mode: 0o755 });
  writeFileSync(join(dir, "clock"), "1700000000 120\n");
  const env = { ...process.env, TG_ROOT: dir, TG_TEST_TOOL: tool, TG_TEST_HUB: HUB };
  return {
    env,
    hub: (...args: string[]) => { const r = spawnSync(HUB, ["--set-clock", ...args], { env, encoding: "utf8" }); return [r.status, r.stdout.trim()]; },
    clock: () => readFileSync(join(dir, "clock"), "utf8").trim().split(" ").map(Number),
    calls: () => existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [],
  };
}
const WANTED = Date.UTC(2027, 1, 28, 23, 59, 40);
const near = (s: number) => assert.ok(s * 1000 >= WANTED && s * 1000 <= WANTED + 2500, new Date(s * 1000).toISOString());

describe("hub: --set-clock", () => {
  test("sends DJI's message and reads the clock back; west, east and half-hour zones", () => {
    for (const [zone, kept] of [[60, 60], [0, 0], [-300, -300], [330, 300], [-210, -180]]) {
      const g = goggles();
      assert.deepEqual(g.hub(String(WANTED), String(zone)), [0, "clock: set"]);
      const [utc, z] = g.clock();
      near(utc);
      assert.equal(z, kept);
      assert.match(g.calls()[0], /^-S test -R diag -g 28 -t 1 -s 0 -c 4a -a 40 eb07[0-9a-f]{14} /);
    }
  });

  test("keep: the zone the goggles have", () => {
    const g = goggles();
    assert.deepEqual(g.hub(String(WANTED), "keep"), [0, "clock: set"]);
    assert.equal(g.clock()[1], 120);
    near(g.clock()[0]);
  });

  test("the tool starts shortly before the second it sends, for the time the message takes", () => {
    const leads = [1, 2, 3].map(() => {
      const g = goggles();
      assert.equal(g.hub(String(Date.now()), "0")[0], 0);
      return g.clock()[0] * 1000 - Number(readFileSync(join(g.env.TG_ROOT, "started"), "utf8"));
    });
    // a busy machine only makes it later
    const best = Math.max(...leads);
    assert.ok(best > 0 && best <= device.clock.send_lead_ms, `${leads} ms`);
  });

  test("a refusal, silence, a clock that does not follow and a missing tool are told apart", () => {
    for (const [tool, code] of [["refuse", 3], ["silent", 4], ["stuck", 4], ["none", 5]] as const) {
      const g = goggles(tool), [status, said] = g.hub(String(WANTED), "60");
      assert.equal(status, code, tool);
      assert.match(String(said), /^clock: (?!set$)/);
      assert.deepEqual(g.clock(), [1700000000, 120]);
    }
  });

  test("bad arguments send nothing", () => {
    const g = goggles();
    for (const args of [[], ["x", "60"], [String(WANTED)], [String(WANTED), "900"], [String(WANTED), "60", "-1"], [String(Date.UTC(2101, 0, 1)), "0"], [String(Date.UTC(2001, 0, 1)), "0"]])
      assert.equal(g.hub(...args)[0], 2, args.join(" "));
    assert.deepEqual(g.calls(), []);
  });

  test("the SDK header: same result, without the caller's LD_PRELOAD; two callers take turns and neither is late", async () => {
    const g = goggles(), run = () => spawn(CLIENT, [String(WANTED), "60"], { env: { ...g.env, LD_PRELOAD: "libm.so.6" }, stdio: "ignore" });
    const t0 = Date.now(), codes = await Promise.all([run(), run()].map(async (p) => (await once(p, "exit"))[0]));
    assert.deepEqual(codes, [0, 0]);
    assert.equal(g.calls().length, 2);
    assert.ok(g.calls().every((c) => c.endsWith("preload=")), g.calls().join("\n"));
    const late = g.clock()[0] * 1000 - WANTED;
    assert.ok(late >= 0 && late <= Date.now() - t0 + 1000, `${late} ms`);
    const missing = spawnSync(CLIENT, [String(WANTED), "60"], { env: { ...g.env, TG_TEST_HUB: "/nonexistent" }, encoding: "utf8" });
    assert.equal(missing.stdout, "5 could not be sent\n");
  });
});
