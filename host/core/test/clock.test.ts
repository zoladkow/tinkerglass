// The goggles' clock on fake goggles that act as DJI's do: they take local time and keep their own zone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { clockOffset, clockPayload, describeOffset, formatWall, formatZone, hostWall, parseClock, parseWall, readClock, setClock, wholeHours, zoneAtWall } from "../src/clock.ts";
import { firmwareInfo } from "../src/contract.ts";
import type { Device } from "../src/device.ts";
import { crc16, crc8, frame } from "../src/duml.ts";
import type { BlackboxLink } from "../src/blackbox.ts";

const DAY = 86_400_000;
const hex = (b: ArrayLike<number>) => Buffer.from(Array.from(b)).toString("hex");

/** Goggles `behind` ms behind the host, at GMT+2; sleeping moves the time. `short`: a firmware that
 *  knows the message without the zone only. */
function goggles(o: { behind?: number; status?: number; deaf?: number; stuck?: boolean; short?: boolean; zone?: number; hub?: string; fw?: ReturnType<typeof firmwareInfo> } = {}) {
  let t = Date.UTC(2026, 11, 19, 13, 52, 48, 400), deaf = o.deaf ?? 0;
  const now = () => t;
  let ahead = -(o.behind ?? 0), zone = o.zone ?? 120;
  const frames: Uint8Array[] = [], commands: string[] = [], opened: string[] = [];
  const dev: Device = {
    label: "fake", firmware: o.fw,
    sh: async (cmd) => {
      commands.push(cmd);
      const set = /--set-clock (-?\d+) (-?\d+)/.exec(cmd);
      if (set) {
        if (o.hub === "clock: set") { zone = Number(set[2]); ahead = Number(set[1]) + zone * 60_000 - hostWall(t); }
        return { out: o.hub === undefined ? "TG_NO_HUB\n" : `${o.hub}\n`, code: 0 };
      }
      const wall = hostWall(t) + ahead;
      return { out: `${Math.floor(wall / 1000) - zone * 60} ${formatWall(wall)}\n`, code: 0 };
    },
    push: async () => {}, pull: async () => new Uint8Array(),
  };
  const link: BlackboxLink = {
    exchange: async (f) => {
      frames.push(f);
      if (deaf-- > 0) return null;
      const p = f.subarray(11, f.length - 2);
      const status = p.length !== 7 && (o.short || p.length !== 9) ? 0xe6 : o.status ?? 0;
      if (p.length === 9 && !status) {
        const west = -Math.trunc(((p[7] | (p[8] << 8)) << 16 >> 16) / 60) * 60;
        if (west || f[4] !== 0x2a) zone = west ? -west : 0;    // no zone and zone 0 are the same from 0x2a
      }
      if (!status && !o.stuck) ahead = Date.UTC(p[0] | (p[1] << 8), p[2] - 1, p[3], p[4], p[5], p[6]) - hostWall(t);
      const head = [f[5], f[4], f[6], f[7]];
      // the arrival's empty ACK first, then the answer
      return Uint8Array.from([...frame([...head, 0x80, f[9], f[10]]), ...frame([...head, 0xc0, f[9], f[10], status])]);
    },
  };
  return { dev, open: async () => { opened.push("open"); return { link, close: async () => { opened.push("close"); } }; }, opened, frames, commands, opts: { now, sleep: async (ms: number) => { t += ms; } } };
}

test("the payload is the one the goggles took", () => {
  const wall = parseWall("2026-12-19 14:52:49")!;
  assert.equal(hex(clockPayload(wall, null)), "ea070c130e3431");
  assert.equal(hex(clockPayload(wall, 60)), "ea070c130e34313c00");
  assert.equal(hex(clockPayload(wall, -180)), "ea070c130e34314cff");
  assert.throws(() => clockPayload(parseWall("1999-01-01 00:00")!, 0), RangeError);
});

test("typed dates: only real ones", () => {
  assert.equal(formatWall(parseWall("2026-12-19 14:52")!), "2026-12-19 14:52:00");
  assert.equal(parseWall("2026-12-19T14:52:49"), parseWall(" 2026-12-19 14:52:49 "));
  for (const bad of ["2026-02-30 10:00", "2026-12-19 25:00", "2026-13-01 10:00", "19.12.2026 14:52", "14:52", ""]) assert.equal(parseWall(bad), null, bad);
});

test("the goggles' date output: time and zone, also half-hour zones", () => {
  assert.deepEqual(parseClock("1797714486 2026-12-19 23:08:06\r\n"), { wall: parseWall("2026-12-19 23:08:06"), zoneMin: 120 });
  assert.equal(parseClock(`${Date.UTC(2026, 0, 1) / 1000} 2025-12-31 20:30:00`)!.zoneMin, -210);
  assert.equal(parseClock("date: bad format"), null);
  assert.equal(formatZone(120), "UTC+2");
  assert.equal(formatZone(-210), "UTC-3:30");
});

test("an offset in words", () => {
  assert.equal(describeOffset(-2), "in step");
  assert.equal(describeOffset(-3), "3 seconds behind");
  assert.equal(describeOffset(3600), "60 minutes ahead");
  assert.equal(describeOffset(-33 * 86_400), "33 days behind");
});

// nothing here depends on the model: same message, same read
for (const fw of [firmwareInfo("01.00.1600", "zv902"), firmwareInfo("01.00.0900", "zv300")])
  test(`sync on ${fw.platform}: DJI's message as a second begins, then the clock read back`, async () => {
    const g = goggles({ behind: 33 * DAY, fw });
    assert.equal(describeOffset(clockOffset(await readClock(g.dev, g.opts.now))), "33 days behind");
    const r = await setClock(g.dev, g.open, { ...g.opts, zoneMin: 60 });
    assert.ok(Math.abs(clockOffset(r)) <= 1);
    assert.equal(r.zoneMin, 60);
    assert.equal(g.frames.length, 1);
    const f = g.frames[0];
    assert.deepEqual([f[4], f[5], f[8], f[9], f[10]], [0x2a, 0x3c, 0x40, 0x00, 0x4a]);
    assert.equal(hex(f.subarray(11, f.length - 2)), hex(clockPayload(hostWall(Date.UTC(2026, 11, 19, 13, 52, 49)), 60)));
    assert.equal(f[3], crc8(f.subarray(0, 3)));
    assert.equal(f[f.length - 2] | (f[f.length - 1] << 8), crc16(f.subarray(0, f.length - 2)));
    assert.ok(g.commands.every((c) => /^date "\+/.test(c) || c.includes("--set-clock")));
    assert.deepEqual(g.opened, ["open", "close"]);
  });

test("with tinkerglass on the Goggles 3: its program sets the clock, USB stays closed", async () => {
  const g = goggles({ behind: 33 * DAY, fw: firmwareInfo("01.00.1600", "zv902"), hub: "clock: set" });
  const r = await setClock(g.dev, g.open, { ...g.opts, zoneMin: -210 });
  assert.ok(Math.abs(clockOffset(r)) <= 1);
  assert.equal(r.zoneMin, -180);
  assert.deepEqual(g.opened, []);
});

test("a program that cannot, or is not sure, leaves it to USB; the N3's shell cannot run it at all", async () => {
  for (const [hub, platform, asked] of [["usage: tinkerglass_hub", "zv902", true], ["clock: no confirmation; the time may be set", "zv902", true], ["clock: set", "zv300", false]] as const) {
    const g = goggles({ behind: DAY, fw: firmwareInfo(null, platform), hub });
    assert.ok(Math.abs(clockOffset(await setClock(g.dev, g.open, g.opts))) <= 1);
    assert.equal(g.commands.some((c) => c.includes("--set-clock")), asked);
    assert.deepEqual(g.opened, ["open", "close"]);
  }
});

test("a year the goggles don't take is refused before anything is sent", async () => {
  const g = goggles({ hub: "clock: set" });
  await assert.rejects(setClock(g.dev, g.open, { ...g.opts, time: () => parseWall("2101-01-01 00:00")! }), RangeError);
  assert.deepEqual([g.commands, g.opened], [[], []]);
});

test("a chosen time, far from the host's", async () => {
  const g = goggles();
  const start = g.opts.now(), wanted = parseWall("2030-01-02 03:04:05")!;
  const r = await setClock(g.dev, g.open, { ...g.opts, time: () => wanted + g.opts.now() - start });
  assert.ok(Math.abs(r.wall - wanted) <= 2000, formatWall(r.wall));
});

test("no answer: sent again with the time it is by then, given up after three", async () => {
  const g = goggles({ behind: DAY, deaf: 1 });
  await setClock(g.dev, g.open, g.opts);
  assert.equal(g.frames.length, 2);
  assert.notEqual(hex(g.frames[0].subarray(11, 18)), hex(g.frames[1].subarray(11, 18)));
  const silent = goggles({ deaf: 9 });
  await assert.rejects(setClock(silent.dev, silent.open, silent.opts), /did not answer/);
  assert.equal(silent.frames.length, 3);
});

test("a refusal, and a clock that does not follow, are errors", async () => {
  const no = goggles({ status: 0xe0 });
  await assert.rejects(setClock(no.dev, no.open, no.opts), /refused .*0xe0/);
  assert.equal(no.frames.length, 1);
  const stuck = goggles({ behind: DAY, stuck: true });
  await assert.rejects(setClock(stuck.dev, stuck.open, stuck.opts), /their clock shows 2026-12-18/);
});

test("time zones: UTC, west, and half hours, which the goggles cut off", async () => {
  for (const [host, kept] of [[0, 0], [-300, -300], [330, 300], [-210, -180], [60, 60]]) {
    const g = goggles({ behind: DAY });
    const r = await setClock(g.dev, g.open, { ...g.opts, zoneMin: host });
    assert.equal(r.zoneMin, kept, `host ${host}`);
    assert.equal(wholeHours(host) + 0, kept);
    assert.ok(Math.abs(clockOffset(r)) <= 1, "the local time is right all the same");
  }
});

test("a firmware that takes no zone gets the time alone", async () => {
  const g = goggles({ behind: DAY, short: true });
  const r = await setClock(g.dev, g.open, { ...g.opts, zoneMin: 60 });
  assert.deepEqual(g.frames.map((f) => f.length - 13), [9, 7]);
  assert.equal(r.zoneMin, 120);
  assert.ok(Math.abs(clockOffset(r)) <= 1);
});

test("a typed date has the zone of its own season", { skip: process.env.TZ !== "Europe/Warsaw" }, () => {
  assert.equal(zoneAtWall(parseWall("2026-12-19 14:52")!), 60);
  assert.equal(zoneAtWall(parseWall("2026-07-19 14:52")!), 120);
});
