// SELinux for host connections: goggles that booted stock are made permissive once, when the ADB
// connection opens (docs/safety.md, I8). `setenforce 0` is not allowed there; toolya's method
// writes the enforce byte of the kernel's selinux_state through busybox devmem.
import { firmwareFromBuild, firmwareInfo, type FirmwareInfo } from "./contract.ts";
import type { Device } from "./device.ts";

export type SelinuxMode = "Enforcing" | "Permissive" | "unknown";

export async function selinuxMode(dev: Device): Promise<SelinuxMode> {
  // The ADB root shell (u:r:su:s0) may not read the mode while enforcing: both
  // getenforce and the sysfs file then say "Permission denied". A permissive
  // kernel denies nothing, so a denial itself means enforcing (seen on fw 01.00.1600).
  let denied = false;
  for (let i = 0; i < 3; i++) {
    const r = await dev.sh("getenforce 2>&1 || cat /sys/fs/selinux/enforce 2>&1");
    const t = r.out.trim();
    if (/^permissive$/i.test(t) || t === "0") return "Permissive";
    if (/^enforcing$/i.test(t) || t === "1") return "Enforcing";
    if (/permission denied/i.test(t)) denied = true;
  }
  return denied ? "Enforcing" : "unknown";
}

/** Every value here is the *connected* device's own platform (contract.ts `firmwareInfo`'s
 *  `other` branch): on a platform we hold no verified address for, `fw.selinuxState` is empty
 *  and the loop below iterates zero times — never another platform's addresses against this
 *  kernel's memory. */
export function devmemScript(fw: FirmwareInfo): string {
  const addrs = fw.selinuxState.join(" ");
  return `for A in ${addrs}; do V=$(busybox devmem $A 32 2>/dev/null) || continue; ` +
    `case "$V" in ${fw.selinuxSignature.join("|")}) busybox devmem $(printf 0x%X $((A+${fw.selinuxEnforceOffset}))) 8 0x00; break;; esac; done`;
}

/** The one sentence for goggles that stayed enforcing: the warning when they connect and the
 *  error of every operation that needs permissive. */
export const stayedEnforcing = (fw: FirmwareInfo | undefined) =>
  `SELinux stays enforcing: firmware ${fw?.version ?? "unknown"} has no known selinux_state address; ` +
  "status, logs and the shell work, installing and starting the mods don't";

/** Once per ADB connection: records the firmware and makes SELinux permissive until the next
 *  reboot; `dev.permissive` is false when the switch did not take. Both are set only once it
 *  finished, so a transport can mark the mode unknown (`permissive` false, no `firmware`). */
export async function connected(dev: Device): Promise<void> {
  const build = (await dev.sh("getprop ro.dji.build.version")).out.trim();
  // "e3t_zv902": the part after the prefix is the handshake's `id=`
  const product = await dev.sh("getprop ro.product.device");
  const fw = firmwareInfo(firmwareFromBuild(build), product.code === 0 ? product.out.trim().replace(/^e3t_/, "") : undefined);
  let permissive = (await selinuxMode(dev)) === "Permissive";
  if (!permissive) {
    await dev.sh(devmemScript(fw));
    permissive = (await settled(dev, "Permissive")) === "Permissive";
  }
  dev.firmware = fw;
  dev.permissive = permissive;
}

/** Refuses on goggles that stayed enforcing (`su` may not `runcon` into the session's domain,
 *  remount /vendor or write /cache), and while the mode is unknown. */
export function requirePermissive(dev: Device): void {
  if (dev.permissive !== false) return;
  throw new Error(dev.firmware ? stayedEnforcing(dev.firmware)
    : "the SELinux mode is not known: the ADB connection did not finish opening; reconnect");
}

/** The mode after a switch. Right after it the shell's answers can get lost for a few seconds
 * (the ADB shell's writes to adbd's socket were refused under enforcing), so
 * look again before giving up. */
async function settled(dev: Device, want: SelinuxMode): Promise<SelinuxMode> {
  let mode: SelinuxMode = "unknown";
  for (let i = 0; i < 30; i++) {
    mode = await selinuxMode(dev).catch(() => "unknown" as const);
    if (mode === want) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  return mode;
}
