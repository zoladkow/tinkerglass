// The device contract of this build's platform (contract/<platform>/*.json, see contract/platforms.ts), typed for TypeScript.
import { device, firmware, platforms } from "../../../contract/platforms.ts";

export { device, firmware };

export type FirmwareStatus = "supported" | "untested" | "unknown";

export interface FirmwareInfo {
  version: string | null;        // formal version from the DUML handshake, e.g. "01.00.1600"
  status: FirmwareStatus;
  latest: string;
  /** null: no DUML command to enable ADB is verified for this platform; never send one to find out */
  adbCmdId: number | null;
  scanCmdIds: number[];
  selinuxState: string[];
  selinuxEnforceOffset: number;
  selinuxSignature: string[];
  /** whether init on this firmware reads our .rc (boot start possible) */
  bootStart: boolean;
  bootStartNote?: string;
  /** set when the device reports another platform than the contract's: the table says nothing about it */
  otherPlatform?: string;
}

interface FwTable {
  latest: string;
  selinux_state: string[];
  selinux_enforce_offset: number;
  selinux_signature: string[];
  adb_cmd_id: number | null;
  scan_cmd_ids: number[];
  firmware: Record<string, { status: string; build?: string; boot_start?: boolean; boot_start_note?: string }>;
}

/** No address, no command, no scan: a platform we hold no contract for gets nothing assumed, same
 *  as `tableFor` returning nothing for one we do hold but that has never been filled in. */
const UNKNOWN_FW: FwTable = { latest: "unknown", selinux_state: [], selinux_enforce_offset: 0, selinux_signature: [], adb_cmd_id: null, scan_cmd_ids: [], firmware: {} };

const tableFor = (id: string): FwTable | undefined => (platforms as Record<string, { firmware: FwTable } | undefined>)[id]?.firmware;

/** `status`/`bootStartNote` describe the *version string*: whether it is one this build's own
 *  target table has an entry for, regardless of platform (so "01.00.1600" from an unrelated
 *  device still reads as a recognized-but-untested version, not an unrecognized one; only a
 *  string nothing has an entry for anywhere reads as "unknown"). `otherPlatform` is set whenever
 *  the reported platform differs from this build's target (`device.platform`), whether or not we
 *  hold a contract for it: it means "warn and ask", unconditionally.
 *
 *  Everything that could act on a different board (`selinuxState`, `selinuxEnforceOffset`,
 *  `selinuxSignature`, `adbCmdId`, `scanCmdIds`) comes only from the *reported* platform's own
 *  contract: this build's target's values never answer for a different board. A platform we hold
 *  no contract for, or hold one for but with nothing verified, gets none of these (`UNKNOWN_FW`):
 *  neither a kernel write nor a DUML send is ever built from a value that belongs to some other
 *  platform than the one actually connected. */
export function firmwareInfo(version: string | null, platform?: string): FirmwareInfo {
  const fwTarget = firmware as unknown as FwTable;
  const e = version ? fwTarget.firmware[version] : undefined;
  const id = platform?.trim();
  const other = id && id !== device.platform ? id.replace(/[^\x20-\x7e]/g, "?").slice(0, 64) : undefined;
  const known = other && id ? tableFor(id) : undefined;
  const own = other ? (known ?? UNKNOWN_FW) : fwTarget;
  return {
    version, status: e ? (e.status === "supported" && !other ? "supported" : "untested") : "unknown", latest: fwTarget.latest,
    adbCmdId: own.adb_cmd_id, scanCmdIds: own.scan_cmd_ids,
    selinuxState: own.selinux_state, selinuxEnforceOffset: own.selinux_enforce_offset, selinuxSignature: own.selinux_signature,
    bootStart: e?.boot_start === true && !other,
    bootStartNote: other ? (known ? `not tested on platform "${other}"` : `platform "${other}" is not known`) : e ? e.boot_start_note : "untested firmware",
    ...(other && { otherPlatform: other }),
  };
}

/** The firmware of the unit ADB reached, after a handshake that may have named it too. ADB wins. The handshake's
 *  version stands in only for the picked unit, and only where ADB could not have named it (no `build` listed). */
export function adoptedFirmware(handshake: FirmwareInfo | null, adb: FirmwareInfo, picked: boolean): FirmwareInfo {
  const known = picked ? handshake : null;
  const builds = firmware.firmware as Record<string, { build?: string }>;
  const fallback = known?.version && !builds[known.version]?.build ? known.version : null;
  return firmwareInfo(adb.version ?? fallback, adb.otherPlatform ?? known?.otherPlatform);
}

/** Device path of a file in a contract dir. */
export const devPath = (dir: keyof typeof device.paths, name?: string) =>
  name ? `${device.paths[dir]}/${name}` : device.paths[dir];

export const TGD = `${device.paths.current}/${device.files.tgd}`;

/** The command for an interactive root shell (web terminal, `tg dev shell` without a command).
 * DJI's /system/etc/mkshrc, which every interactive mksh runs, loops on `check_secure_debug` on
 * production units ("[sec_debug_state:206] secure debug value 0x0") and waits for a debug
 * password; ENV=/dev/null gives the shell an empty rc instead, and PS1 a prompt. */
export const INTERACTIVE_SHELL = `ENV=/dev/null PS1='tg:$PWD # ' exec ${device.paths.shell} -i`;

/** Formal version from the module build (ro.dji.build.version; the control link reports it joined with
 *  ro.build.display.id as "a|b", so only the part before "|" counts), when ADB is
 *  already on and no DUML handshake told us the formal version. */
export function firmwareFromBuild(build: string): string | null {
  for (const [formal, e] of Object.entries(firmware.firmware as Record<string, { build?: string }>))
    if (e.build === build.split("|")[0].trim()) return formal;
  return null;
}
