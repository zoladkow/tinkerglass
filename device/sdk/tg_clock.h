/*
 * tg_clock.h — set the goggles' clock (header only).
 *
 *   int rc = tg_clock_set(utc_ms, 60);                    // UTC milliseconds, minutes east of UTC
 *   int rc = tg_clock_set(utc_ms, TG_CLOCK_KEEP_ZONE);    // a source without a zone, e.g. NTP
 *   if (rc != TG_CLOCK_OK) { ... tg_clock_strerror(rc) ... }
 *
 * The time is taken as right at the moment of the call: waiting and sending do not make it late.
 * The goggles keep whole hours of the zone, and the time and zone while they are off. The time
 * jumps, so don't call it while recording or flying.
 *
 * It runs core.hub's program, which sends the message, reads the clock back and exits; the hub
 * need not be running. It blocks for about a second, at worst 20: never call it on a UI thread.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_CLOCK_H
#define TG_CLOCK_H

#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "tg_contract.h"

#ifdef __cplusplus
extern "C" {
#endif

#define TG_CLOCK_KEEP_ZONE INT32_MIN

/* Results, also the program's exit codes. */
#define TG_CLOCK_OK 0              /* set, and read back */
#define TG_CLOCK_BAD_TIME 2        /* outside the years or zones the goggles take */
#define TG_CLOCK_REFUSED 3         /* the goggles answered no */
#define TG_CLOCK_UNCONFIRMED 4     /* sent, but no answer or another time read back: may be set */
#define TG_CLOCK_NOT_SENT 5        /* the program or DJI's tool could not be run */
#define TG_CLOCK_BUSY 6            /* others were setting it all the while */

static inline const char *tg_clock_strerror(int rc) {
    switch (rc) {
    case TG_CLOCK_OK: return "set";
    case TG_CLOCK_BAD_TIME: return "not a time the goggles take";
    case TG_CLOCK_REFUSED: return "the goggles refused the time";
    case TG_CLOCK_UNCONFIRMED: return "no confirmation; the time may be set";
    case TG_CLOCK_NOT_SENT: return "could not be sent";
    case TG_CLOCK_BUSY: return "something else is setting the clock";
    default: return "unknown result";
    }
}

static inline int tg_clock_set(int64_t utc_ms, int zone_min) {
    extern char **environ;
    struct timespec ts;
    char utc[24], zone[16], at[24];
    const char *path = TG_PATH_HUB_PROGRAM;
#ifdef TG_HOST
    if (getenv("TG_TEST_HUB")) path = getenv("TG_TEST_HUB");
#endif
    clock_gettime(CLOCK_BOOTTIME, &ts);
    snprintf(at, sizeof at, "%lld", (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000);
    snprintf(utc, sizeof utc, "%lld", (long long)utc_ms);
    if (zone_min == TG_CLOCK_KEEP_ZONE) snprintf(zone, sizeof zone, "keep");
    else snprintf(zone, sizeof zone, "%d", zone_min);
    char *argv[] = { (char *)"tinkerglass_hub", (char *)"--set-clock", utc, zone, at, NULL };
    /* a caller inside dji_glasses: the program must not load the mods. Built before the fork,
     * after which a threaded process may not allocate. */
    size_t n = 0, k = 0;
    while (environ && environ[n]) n++;
    char **env = (char **)calloc(n + 1, sizeof *env);
    if (!env) return TG_CLOCK_NOT_SENT;
    for (size_t i = 0; i < n; i++)
        if (strncmp(environ[i], "LD_PRELOAD=", 11)) env[k++] = environ[i];
    pid_t pid = fork();
    if (pid == 0) {
        int nul = open("/dev/null", O_RDWR);
        if (nul >= 0) { dup2(nul, 0); dup2(nul, 1); dup2(nul, 2); }
        execve(path, argv, env);
        _exit(TG_CLOCK_NOT_SENT);
    }
    free(env);
    if (pid < 0) return TG_CLOCK_NOT_SENT;
    int st;
    pid_t r;
    do r = waitpid(pid, &st, 0); while (r < 0 && errno == EINTR);
    return r == pid && WIFEXITED(st) ? WEXITSTATUS(st) : TG_CLOCK_UNCONFIRMED;
}

#ifdef __cplusplus
}
#endif
#endif /* TG_CLOCK_H */
