// The device contract of this build's platform (contract/<platform>/*.json, see contract/platforms.ts), typed for TypeScript.
import { device, firmware } from "../../../contract/platforms.ts";

export { device, firmware };

export type FirmwareStatus = "supported" | "untested" | "unknown";

export interface FirmwareInfo {
  version: string | null;        // formal version from the DUML handshake, e.g. "01.00.1600"
  status: FirmwareStatus;
  latest: string;
  adbCmdId: number;
  selinuxState: string[];
  selinuxEnforceOffset: number;
  /** whether init on this firmware reads our .rc (boot start possible) */
  bootStart: boolean;
  bootStartNote?: string;
  /** set when the device reports another platform than the contract's: the table says nothing about it */
  otherPlatform?: string;
}

/** The table is one platform's (`device.platform`): the same version on another one is untested, without
 *  boot start. `platform` is what the device reports; absent or empty says nothing. */
export function firmwareInfo(version: string | null, platform?: string): FirmwareInfo {
  const fw = firmware.firmware as Record<string, { status: string; boot_start?: boolean; boot_start_note?: string }>;
  const e = version ? fw[version] : undefined;
  const id = platform?.trim();
  const other = id && id !== device.platform ? id.replace(/[^\x20-\x7e]/g, "?").slice(0, 64) : undefined;
  // the kernel and DUML values are one set for every firmware
  return {
    version, status: e ? (e.status === "supported" && !other ? "supported" : "untested") : "unknown", latest: firmware.latest,
    adbCmdId: firmware.adb_cmd_id, selinuxState: firmware.selinux_state, selinuxEnforceOffset: firmware.selinux_enforce_offset,
    bootStart: e?.boot_start === true && !other,
    bootStartNote: other ? `not tested on platform "${other}"` : e ? e.boot_start_note : "untested firmware",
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
