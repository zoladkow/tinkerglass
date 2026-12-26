// Checks on real goggles what the clock code (host/core/src/clock.ts, device/core/hub/clock.c)
// assumes. Written for the Goggles 3, which nobody has tried it on; steps in clock-check.md.
//
//   node host/dev/clock-check.ts              every way in, then the right time again
//   node host/dev/clock-check.ts quick        one set per way (head tracking or analog running)
//   node host/dev/clock-check.ts before-off   leaves a wrong time and zone on purpose
//   node host/dev/clock-check.ts after-on     whether they outlived the power-off, then the right time
//
// Options: --yes (no question), --serial=S. It changes only the clock (the program also writes its log and lock).
// The report has no serial number in it.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { platform, release } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { connectDevice } from "../cli/src/adb.ts";
import { formatZone, hostZoneMin, readClock, wholeHours, type ClockReading } from "../core/src/clock.ts";
import { device } from "../core/src/contract.ts";
import { shOk, sleep, type Device } from "../core/src/device.ts";

const C = device.clock;
const AHEAD_MS = 600_000;          // far enough from the right time to be no accident
const HUB = `${device.paths.current}/${device.files.hub}`;
const TGD = `${device.paths.current}/${device.files.tgd}`;
const DOMAIN = `runcon ${device.init.session_domain} `;
const OUT = join(resolve(fileURLToPath(import.meta.url), "../../.."), "out");
const STATE = join(OUT, "clock-check-state.json");

export type Mode = "all" | "quick" | "before-off" | "after-on";
export interface Result { name: string; result: "pass" | "FAIL" | "skipped"; detail: string }
interface SavedState { zone: number; at: number }
export interface Opts { mode: Mode; say: (s: string) => void; load: () => SavedState | null; save: (s: SavedState | null) => void }

class Skip extends Error {}
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const must = (ok: boolean, what: string) => { if (!ok) throw new Error(what); };
const tail = (s: string) => s.trim().replace(/\s+/g, " ").slice(-160);

/** Waits for the goggles' clock to begin a second: that second and the uptime then, both in ms.
 *  Both are the goggles' own, so ADB's delay is not in them. */
async function tick(dev: Device): Promise<{ utc: number; up: number }> {
  const out = await shOk(dev, "s=$(date +%s); while n=$(date +%s); [ \"$n\" = \"$s\" ]; do :; done; read u r < /proc/uptime; echo \"$n $u\"");
  const m = /^(\d+) (\d+)\.(\d\d)$/m.exec(out.trim());
  if (!m) throw new Error(`no clock or uptime: ${tail(out)}`);
  return { utc: Number(m[1]) * 1000, up: Number(m[2]) * 1000 + Number(m[3]) * 10 };
}
async function uptime(dev: Device): Promise<number> {
  const m = /^(\d+)\.(\d\d)/.exec((await shOk(dev, "cat /proc/uptime")).trim());
  if (!m) throw new Error("no uptime");
  return Number(m[1]) * 1000 + Number(m[2]) * 10;
}

/** The goggles' time and zone are the wanted ones; `ahead` as against this computer, in UTC. */
function expectClock(r: ClockReading, ahead: number, zone: number): string {
  const off = Math.round((r.wall - r.zoneMin * 60_000 - (r.hostWall - hostZoneMin() * 60_000) - ahead) / 1000);
  must(Math.abs(off) <= C.tolerance_s && r.zoneMin === zone,
    `expected ${ahead / 1000} s ahead in ${formatZone(zone)}; the time is ${off} s off that, the zone is ${formatZone(r.zoneMin)}`);
  return `${formatZone(zone)}, within ${C.tolerance_s} s`;
}

/** The message's payload: local time (year little endian), then the zone, as clock.c makes it. */
function payloadOf(utc: number, zone: number): string {
  const d = new Date(utc + zone * 60_000), y = d.getUTCFullYear();
  return Buffer.from([y & 0xff, y >> 8, d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(),
    zone & 0xff, (zone >> 8) & 0xff]).toString("hex");
}

/** DJI's tool, with the arguments device/core/hub/clock.c gives it. Returns how long the goggles took
 *  from the tool's start to the new time (send_lead_ms is made from this). */
async function byTool(dev: Device, prefix: string, zone: number, ahead = AHEAD_MS): Promise<string> {
  const utc = Math.floor((Date.now() + ahead) / 1000) * 1000;
  const r = await dev.sh(`read u r < /proc/uptime; echo "up $u"; ${prefix}timeout 10 ${C.tool} -S test -R diag -g ${C.target & 31} -t ${C.target >> 5} -s ${C.cmd_set.toString(16)} -c ${C.cmd_id.toString(16)} -a 40 ${payloadOf(utc, zone)} 2>&1`);
  const status = /Resp message[^\n]*\n\s*([0-9a-f]{2})/i.exec(r.out)?.[1];
  must(status === "00", `answer ${status ?? "none"}, exit ${r.code}: ${tail(r.out)}`);
  await sleep(1500);
  const c = await readClock(dev), ok = expectClock(c, ahead, zone);
  const up = /^up (\d+)\.(\d\d)/m.exec(r.out), t = await tick(dev);
  if (!up) return ok;
  return `answer 00; ${ok}; took effect ${Math.round(utc - (t.utc - t.up) - Number(up[1]) * 1000 - Number(up[2]) * 10)} ms after the start`;
}

/** core.hub's program, as tg_clock_set runs it; `keep` sends the zone the goggles have. */
async function byHub(dev: Device, prefix: string, zone: number | "keep", kept: number): Promise<string> {
  const before = Date.now(), up = await uptime(dev), host = (before + Date.now()) / 2;
  const utc = Math.round(host + AHEAD_MS);
  const r = await dev.sh(`${prefix}${HUB} --set-clock ${utc} ${zone} ${up} 2>&1`);
  must(r.code === 0 && /^clock: set$/m.test(r.out), `exit ${r.code}: ${tail(r.out)}`);
  const ok = expectClock(await readClock(dev), AHEAD_MS, kept), t = await tick(dev);
  const late = Math.round(utc - up - (t.utc - t.up));
  must(Math.abs(late) < 1000, `${ok}, but ${late} ms behind the time it was given`);
  return `${ok}; ${late < 0 ? `${-late} ms ahead of` : `${late} ms behind`} the time it was given`;
}

/** `tgd clock`, with the arguments core.link gives it. */
async function byTgd(dev: Device, zone: number, ahead: number): Promise<string> {
  const before = Date.now(), up = await uptime(dev), utc = Math.round((before + Date.now()) / 2 + ahead);
  const r = await dev.sh(`${TGD} clock ${utc} ${zone} ${up} 2>&1`);
  must(r.code === 0 && /^clock set$/m.test(r.out), `exit ${r.code}: ${tail(r.out)}`);
  return expectClock(await readClock(dev), ahead, zone);
}

export async function check(dev: Device, o: Opts): Promise<Result[]> {
  const results: Result[] = [];
  const step = async (name: string, fn: () => Promise<string>): Promise<boolean> => {
    o.say(`… ${name}`);
    let r: Result;
    try { r = { name, result: "pass", detail: await fn() }; }
    catch (e) { r = { name, result: e instanceof Skip ? "skipped" : "FAIL", detail: message(e) }; }
    results.push(r);
    o.say(`  ${r.result}: ${r.detail}`);
    return r.result === "pass";
  };
  const home = wholeHours(hostZoneMin()) + 0, zoneB = home === -300 ? 60 : -300;
  // `tgd clock`, which core.link runs for `tg clock sync`; without this branch's build, DJI's tool itself
  const set = async (ahead: number, zone: number): Promise<string> => {
    let why: string;
    try { return `${await byTgd(dev, zone, ahead)}; by tgd clock`; }
    catch (e) { why = message(e); }
    return `${await byTool(dev, "", zone, ahead)}; by DJI's tool, as tgd clock did not: ${why}`;
  };
  // in a half-hour zone the local time is the right one, as after `tg clock sync`
  const rightTime = () => step("the right time again", () => set((hostZoneMin() - home) * 60_000, home));

  if (o.mode === "before-off") {
    await step("a wrong time and zone, left on purpose", async () => {
      const ok = await set(AHEAD_MS, zoneB);
      o.save({ zone: zoneB, at: Date.now() });
      return ok;
    });
    return results;
  }
  if (o.mode === "after-on") {
    const s = o.load();
    if (!s) throw new Error("run `before-off` first, then switch the goggles off and on");
    try {
      await step("the goggles were off in between", async () => {
        const up = await uptime(dev), since = Date.now() - s.at;
        must(up < since, "they have been on since `before-off`: switch them off and on first");
        return `${Math.round(since / 1000)} s after \`before-off\`, on for ${Math.round(up / 1000)} s`;
      });
      // a day switched off may cost a few seconds, unlike the checks right after a set
      await step("the time outlived the power-off", async () => {
        const r = await readClock(dev);
        const off = (r.wall - r.zoneMin * 60_000 - (r.hostWall - hostZoneMin() * 60_000) - AHEAD_MS) / 1000;
        must(Math.abs(off) <= 30, `${Math.round(off)} s off the time set before`);
        return `${off.toFixed(1)} s off the time set before`;
      });
      await step("the zone outlived the power-off", async () => {
        const r = await readClock(dev);
        must(r.zoneMin === s.zone, `set ${formatZone(s.zone)}, now ${formatZone(r.zoneMin)}`);
        return formatZone(r.zoneMin);
      });
    } finally { if (await rightTime()) o.save(null); }
    return results;
  }

  const all = o.mode === "all";
  try {
    const tool = await step(`${C.tool} is there`, async () => { await shOk(dev, `test -x ${C.tool}`); return "yes"; });
    const toolRoute = (prefix: string, zone: number) => async () => { if (!tool) throw new Skip("no tool"); return byTool(dev, prefix, zone); };
    await step("DJI's tool straight to 0x3c, from the ADB shell", toolRoute("", home));
    if (all) await step("the same in the mods' SELinux domain", toolRoute(DOMAIN, zoneB));

    // a time it refuses: tells a core.hub that knows --set-clock from an older one, sets nothing
    const hub = await step("core.hub with --set-clock is installed", async () => {
      const r = await dev.sh(`test -x ${HUB} && ${HUB} --set-clock 0 0 2>&1`);
      if (!/^clock: /m.test(r.out)) throw new Skip("no, or an older one: install this branch's build first (clock-check.md)");
      return "yes";
    });
    const hubRoute = (prefix: string, zone: number | "keep", kept: number) => async () => { if (!hub) throw new Skip("not installed"); return byHub(dev, prefix, zone, kept); };
    await step("tg_clock_set's program, in the mods' domain", hubRoute(DOMAIN, home, home));
    if (all) {
      await step("the same from the ADB shell", hubRoute("", zoneB, zoneB));
      await step("zone kept (a source without one, such as NTP)", hubRoute(DOMAIN, "keep", zoneB));
      await step("zone UTC", hubRoute(DOMAIN, 0, 0));
      await step("half-hour zone UTC+5:30, stored as UTC+5", hubRoute(DOMAIN, 330, 300));
      for (let i = 1; i <= 4; i++) await step(`timing, run ${i} of 4`, hubRoute(DOMAIN, home, home));
    }
  } finally {
    await rightTime();
  }
  return results;
}

/** What may change the outcome, as the goggles report it. */
async function conditions(dev: Device): Promise<string[]> {
  const get = async (cmd: string) => (await dev.sh(cmd)).out.trim();
  const tg = await get(`readlink ${device.paths.current}`), mode = await get("getenforce");
  const imu = await get(`test -e ${device.paths.run}/${device.files.hub_imu_on} && echo on || echo off`);
  let commit = "?";
  try { commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: OUT, encoding: "utf8" }).trim(); } catch { /* no git */ }
  return [
    `goggles: ${await get("getprop ro.product.device") || "unknown"}, firmware ${dev.firmware?.version ?? "unknown"}`,
    `SELinux: ${mode || "unknown"}${/^enforcing/i.test(mode) ? " (failures may come from that: start the mods or run `pnpm tg status`, then try again)" : ""}; USB: ${await get("getprop sys.usb.config")}`,
    `tinkerglass: ${tg ? tg.replace(/^.*\//, "") : "not installed"}, modded UI ${await get("grep -l tinkerglass /proc/$(pidof dji_glasses | cut -d' ' -f1)/maps 2>/dev/null") ? "running" : "not running"}`,
    `head tracking: ${imu}; dji_gfsk_agent: ${await get("getprop init.svc.dji_gfsk_agent") || "not there"} (stopped while Analog FPV is on)`,
    `computer: ${platform()} ${release()}, Node ${process.version}, ${formatZone(hostZoneMin())}; commit ${commit}`,
  ];
}

// an error about several devices names their serials
const cell = (s: string) => s.replace(/serial [^,)\s]+/g, "serial …").replace(/\|/g, "\\|").replace(/\s+/g, " ");
export const report = (mode: string, facts: string[], results: Result[]) =>
  [`### clock-check ${mode}`, "", ...facts.map((f) => `- ${f}`), "", "| Check | Result | Detail |", "|---|---|---|",
    ...results.map((r) => `| ${cell(r.name)} | ${r.result} | ${cell(r.detail)} |`), ""].join("\n");

async function main(argv: string[]): Promise<number> {
  const serial = argv.find((a) => a.startsWith("--serial="))?.slice(9), modes = argv.filter((a) => !a.startsWith("--"));
  const mode = (modes[0] ?? "all") as Mode;
  if (modes.length > 1 || !["all", "quick", "before-off", "after-on"].includes(mode) || argv.some((a) => a.startsWith("--") && a !== "--yes" && !a.startsWith("--serial=")))
    throw new Error("usage: node host/dev/clock-check.ts [all | quick | before-off | after-on] [--yes] [--serial=S]");
  if (!argv.includes("--yes")) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const a = await rl.question("This moves the goggles' clock back and forth by 10 minutes. They must not be recording or flying. Go on? [y/N] ");
    rl.close();
    if (!/^y(es)?$/i.test(a.trim())) return 1;
  }
  const dev = await connectDevice(serial);
  process.on("SIGINT", () => { console.log("\nStopped. The clock may be WRONG now: run this again, or pnpm tg clock sync."); process.exit(130); });
  mkdirSync(OUT, { recursive: true });
  const facts = await conditions(dev);
  const results = await check(dev, {
    mode, say: (s) => console.log(s),
    load: () => { try { return JSON.parse(readFileSync(STATE, "utf8")) as SavedState; } catch { return null; } },
    save: (s) => s ? writeFileSync(STATE, JSON.stringify(s)) : rmSync(STATE, { force: true }),
  });
  const text = report(mode, facts, results), file = join(OUT, `clock-check-${mode}.md`);
  writeFileSync(file, text);
  console.log(`\n${text}\nAlso in ${file}. Please paste it into the pull request, failures too.`);
  if (mode === "before-off") console.log("The clock is now 10 minutes ahead ON PURPOSE. Switch the goggles off and on, then run `after-on`.");
  else if (results.at(-1)?.result !== "pass") console.log("The clock may still be WRONG: run pnpm tg clock sync, or set it with the tool you used before.");
  return results.some((r) => r.result === "FAIL") ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).then((c) => process.exit(c), (e: unknown) => { console.error(message(e)); process.exit(1); });
