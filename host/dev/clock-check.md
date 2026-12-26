# Setting the clock on a Goggles 3: what to check

The clock code (PR #273) was written and tested on a Goggles N3. This checks what it assumes about the
Goggles 3. `clock-check.ts` does the work and prints a table; please paste every table into the pull
request, failures too: a failure is as useful as a pass.

**What it does to the goggles:** it moves the clock back and forth by 10 minutes and changes the time
zone, then sets both to your computer's. It sends the same DJI message as the pull request. The only files
it touches are tinkerglass's own log and lock. Don't run it while recording or flying. The tables contain
firmware and tinkerglass versions, but no
serial number.

You need: a Goggles 3, a battery, the USB cable, Node 24, pnpm, adb, and for step 3 either the GitHub
CLI `gh` (logged in: `gh auth login`) or the Android NDK (`pnpm tg doctor` says what is missing).

## Steps

1. **Get the branch.**

   ```sh
   git clone https://github.com/zoladkow/tinkerglass && cd tinkerglass
   git checkout users/zoladkow/clock-g3-check-main
   pnpm install
   pnpm tg adb
   ```

2. **Before installing anything**, with whatever is on the goggles now. This is the most important test and
   takes a few seconds:

   ```sh
   node host/dev/clock-check.ts quick
   ```

   It shows whether DJI's own tool can set the clock at all. The checks of `core.hub` are skipped here.
   (If Node says `Unknown file extension ".ts"`, use `node_modules/.bin/tsx` instead of `node`.)

3. **With this branch on the goggles.** This installs into RAM; a restart brings your version back.

   Without an NDK, install the build CI made of this branch. Take the newest run's number from the first
   command; of the zips it downloads, the Goggles 3's is the one without `-zv300` in its name:

   ```sh
   gh run list -R zoladkow/tinkerglass --workflow ci.yml --branch users/zoladkow/clock-g3-check-main -L 1
   gh run download <run number> -R zoladkow/tinkerglass -n bundle -D out/clock-ci
   pnpm tg dev push --bundle=out/clock-ci/<the zip>
   ```

   With an NDK, `pnpm tg dev push` builds it instead. Then:

   ```sh
   node host/dev/clock-check.ts
   pnpm tg clock sync
   ```

4. **While something else uses the hardware.** Skip what you don't have.

   - [ ] Head tracking on (a mod that uses it running): `node host/dev/clock-check.ts quick`.
         The table's header should say `head tracking: on`. Does head tracking still work afterwards?
   - [ ] Analog FPV on: `node host/dev/clock-check.ts quick`.
         The header should say `dji_gfsk_agent: stopped`. Is the picture still fine afterwards?

5. **Switched off and on.** The first command leaves a wrong time **on purpose**; the last one puts it right.

   ```sh
   node host/dev/clock-check.ts before-off
   # switch the goggles off, wait a minute, switch them on, then pnpm tg adb if ADB is off
   node host/dev/clock-check.ts after-on
   ```

6. **By hand.**

   - [ ] `pnpm tg web`, connect, More → Clock → **Sync clock**: does the card say the clocks are in step?
   - [ ] Record a few seconds in the goggles. Is the file's date on the SD card right?

If a run stops halfway, run `quick` again: it ends with the right time. If that fails too, set the clock
with the tool you used before.

## What each check answers

| Check | Assumption | If it fails |
|---|---|---|
| DJI's tool straight to `0x3c` | the message needs no route through `0x0e03` | `clock.c` needs another route on the Goggles 3 |
| … in the mods' SELinux domain | mods may run DJI's tool | `tg_clock_set` cannot work from a mod |
| "took effect … ms after the start" | about 600 ms on the Goggles 3 (610 and 650 in the first runs, with Analog FPV on; 200 on the N3) | another `send_lead_ms` for the Goggles 3 |
| "… ms behind" or "ahead of the time it was given" | close to 0: the program starts DJI's tool 600 ms early (`send_lead_ms`) | the same |
| "the right time again … by tgd clock" | what `tg clock sync` runs on the goggles works | the detail says why DJI's tool was used instead |
| `tg_clock_set`'s program; zones; zone kept | the same results as on the N3 | see the program's answer in the table |
| head tracking on | the tool can share its bus address (test/diag) with the hub's helper | the hub itself has to send the message |
| Analog FPV on | this route does not need `dji_gfsk_agent` | say so in docs/mods.md, or refuse |
| off and on | the radio chip keeps time and zone | the message sets the running clock only |

Not covered: a real mod calling `tg_clock_set` from inside `dji_glasses`. The script runs the same program
in the same SELinux domain instead.
