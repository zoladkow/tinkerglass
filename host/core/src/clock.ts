// The goggles' clock: read over ADB, set with DJI's own "set date" message. core.hub's program sends it
// on the goggles, as it does for mods (device/core/hub/clock.c); where the shell cannot run it (the N3),
// tinkerglass is not installed, or that does not work, it goes over the DUML interface.
// Only DJI's message reaches the clock that keeps the time while the goggles are off; `date` in a
// shell changes the running clock alone, and the next power-on brings the old time back.
//
// DJI's message carries local time and its time zone. Without the zone the goggles convert the time
// with the one they have, and everything they store in UTC (a recording's date) is off by the
// difference. Times here are wall times: what a clock on the wall shows, as milliseconds as if that
// were UTC.
import { backendOf } from "./backend.ts";
import { device } from "./contract.ts";
import { sleep as wait, type Device } from "./device.ts";
import { frame, HOST } from "./duml.ts";
import { parseDumlFrames, type BlackboxLink } from "./blackbox.ts";

const C = device.clock;

export interface ClockReading {
  /** what the goggles' clock showed */
  wall: number;
  /** their time zone, minutes east of UTC */
  zoneMin: number;
  /** what the host's clock showed at that moment */
  hostWall: number;
}

export interface SetClockOpts {
  /** the wall time to set, asked again for every send; the host's by default */
  time?: () => number;
  /** its time zone, minutes east of UTC; the host's by default */
  zoneMin?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  log?: (s: string) => void;
}

/** Minutes east of UTC of this computer, at that moment (daylight saving time counts) */
export const hostZoneMin = (at = Date.now()) => -new Date(at).getTimezoneOffset();
export const hostWall = (at = Date.now()) => at + hostZoneMin(at) * 60_000;

/** Seconds the goggles are ahead of the host (negative: behind), as both clocks show it */
export const clockOffset = (r: ClockReading) => Math.round((r.wall - r.hostWall) / 1000);

const p2 = (n: number) => String(n).padStart(2, "0");

/** "2026-12-19 14:52:49" */
export const formatWall = (wall: number) => new Date(wall).toISOString().slice(0, 19).replace("T", " ");

/** "UTC+2", "UTC-3:30" */
export function formatZone(min: number): string {
  const a = Math.abs(min), m = a % 60;
  return `UTC${min < 0 ? "-" : "+"}${Math.floor(a / 60)}${m ? `:${p2(m)}` : ""}`;
}

/** "in step", "33 days behind", "2 minutes ahead" */
export function describeOffset(seconds: number): string {
  const a = Math.abs(seconds);
  if (a <= C.tolerance_s) return "in step";
  const [n, unit] = a < 120 ? [a, "second"] : a < 7200 ? [Math.round(a / 60), "minute"]
    : a < 172_800 ? [Math.round(a / 3600), "hour"] : [Math.round(a / 86_400), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"} ${seconds < 0 ? "behind" : "ahead"}`;
}

/** A date and time as typed, "2026-12-19 14:52[:49]"; null when it is not a real one. */
export function parseWall(text: string): number | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)(?::(\d\d))?$/.exec(text.trim());
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6] ?? "00"}`;
  const t = Date.parse(`${iso.replace(" ", "T")}Z`);
  return Number.isFinite(t) && formatWall(t) === iso ? t : null;   // 30 February rolls over
}

/** Minutes east of UTC of this computer when its clock shows `wall` (a date in summer has summer's) */
export const zoneAtWall = (wall: number) => {
  const d = new Date(wall);
  return -new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()).getTimezoneOffset();
};

/** The zone the goggles keep for this one: whole hours, the rest dropped */
export const wholeHours = (zoneMin: number) => Math.trunc(zoneMin / 60) * 60;

/** The message's payload: year (little endian), month, day, hour, minute, second, zone */
export function clockPayload(wall: number, zoneMin: number | null): number[] {
  const d = new Date(wall), y = d.getUTCFullYear();
  if (!(y >= C.year_min && y <= C.year_max)) throw new RangeError(`the goggles' clock takes a year from ${C.year_min} to ${C.year_max}`);
  return [y & 0xff, y >> 8, d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(),
    ...(zoneMin === null ? [] : [zoneMin & 0xff, (zoneMin >> 8) & 0xff])];
}

/** `date "+%s %Y-%m-%d %H:%M:%S"`: the zone is the difference, as its name on the goggles
 *  ("GMT" for GMT+2) does not say it */
export function parseClock(out: string): { wall: number; zoneMin: number } | null {
  const m = /^(\d+) (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)$/m.exec(out.replace(/\r/g, ""));
  const wall = m && parseWall(m[2]);
  if (!m || wall === null) return null;
  return { wall, zoneMin: Math.round((wall / 1000 - Number(m[1])) / 60) };
}

/** Read-only. */
export async function readClock(dev: Device, now: () => number = Date.now): Promise<ClockReading> {
  const before = now();
  const r = await dev.sh('date "+%s %Y-%m-%d %H:%M:%S"');
  const c = parseClock(r.out);
  if (!c) throw new Error(`the goggles' clock could not be read: ${r.out.trim().slice(0, 200) || `exit code ${r.code}`}`);
  // the answer is whole seconds, half a second behind on average
  return { ...c, hostWall: hostWall((before + now()) / 2) - 500 };
}

let seq = Math.floor(Math.random() * 0x8000);

export type OpenLink = () => Promise<{ link: BlackboxLink; close: () => Promise<void> }>;

/** Set the clock and the time zone, then read them back: the acknowledgement alone does not say what
 *  time it became. A zone the goggles did not take is in the result, not an error. `open` is called
 *  only when core.hub's program did not set the clock. */
export async function setClock(dev: Device, open: OpenLink, o: SetClockOpts = {}): Promise<ClockReading> {
  const now = o.now ?? Date.now, sleep = o.sleep ?? wait;
  const time = o.time ?? (() => hostWall(now()));
  const zone = wholeHours(o.zoneMin ?? hostZoneMin(now()));
  clockPayload(time(), zone);   // a year the goggles don't take: say so before anything is sent
  if (!await setByHub(dev, time, zone, o.log)) {
    const h = await open();
    try { await setByLink(h.link, time, zone, sleep, o.log); } finally { await h.close(); }
  }
  for (let i = 0; ; i++) {
    const r = await readClock(dev, now);
    const off = Math.round((r.wall - r.hostWall - (time() - hostWall(now()))) / 1000);
    if (Math.abs(off) <= C.tolerance_s) return r;
    if (i === 4) throw new Error(`the goggles accepted the time, but their clock shows ${formatWall(r.wall)}`);
    await sleep(500);
  }
}

async function setByHub(dev: Device, time: () => number, zone: number, log?: (s: string) => void): Promise<boolean> {
  const r = await backendOf(dev.firmware).hubProgram?.(dev, `--set-clock ${Math.round(time() - zone * 60_000)} ${zone}`);
  if (!r) return false;
  // a core.hub from before --set-clock answers with its usage
  const said = /^clock: (.*)$/m.exec(r.out.replace(/\r/g, ""))?.[1];
  log?.(said === "set" ? "the clock was set by tinkerglass on the goggles"
    : `tinkerglass on the goggles did not set the clock (${said ?? "it cannot yet"}); using USB`);
  return said === "set";
}

async function setByLink(link: BlackboxLink, time: () => number, hours: number, sleep: (ms: number) => Promise<unknown>, log?: (s: string) => void): Promise<void> {
  let zone: number | null = hours;
  const send = async (): Promise<number | null> => {
    // the message has whole seconds: send it as one begins
    await sleep(1000 - (((time() % 1000) + 1000) % 1000));
    const wall = time(), sender = zone === 0 ? C.sender_utc : HOST;
    seq = (seq + 1) & 0xffff;
    log?.(`setting the goggles' clock to ${formatWall(wall)}${zone === null ? "" : ` ${formatZone(zone)}`}`);
    const reply = await link.exchange(frame([sender, C.target, seq & 0xff, seq >> 8, 0x40, C.cmd_set, C.cmd_id, ...clockPayload(wall, zone)]), 2000);
    return parseDumlFrames(reply ?? new Uint8Array()).find((x) => x.sender === C.target && x.receiver === sender &&
      x.seq === seq && x.cmdSet === C.cmd_set && x.cmdId === C.cmd_id && x.cmdType === 0xc0 && x.payload.length)?.payload[0] ?? null;
  };
  let status: number | null = null;
  for (let i = 0; i < 3 && status === null; i++) status = await send();
  if (status === C.status_length) {
    log?.("these goggles do not take a time zone with the time; setting the time alone");
    zone = null;
    status = await send();
  }
  if (status === null) throw new Error("the goggles did not answer the message that sets the clock; the clock may be unchanged");
  if (status !== 0) throw new Error(`the goggles refused to set the clock (status 0x${status.toString(16)})`);
}
