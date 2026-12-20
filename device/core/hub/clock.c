// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * clock.c — `tinkerglass_hub --set-clock`: the one place on the goggles that sets their clock.
 *
 * Programs call it through device/sdk/tg_clock.h, hosts over ADB. It runs once and exits, with or
 * without a hub running: nothing starts the hub on the Goggles N3.
 *
 * Only DJI's "set date" message reaches the clock that keeps the time while the goggles are off
 * (contract "clock"). It goes out through DJI's own tool as test/diag, which worked on the N3
 * (fw 01.00.0900). Untested on the Goggles 3, and while the IMU helper holds that same address.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/prctl.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "hub.h"
#include "tg_clock.h"

#define LOG "hub.clock"
#define TOOL_MS 5000
#define LOCK_MS 8000
#define GIVE_UP_S 20                 /* more than every wait here together */
#define READ_TRIES 5                 /* the goggles apply the time a moment after the answer */
#define READ_POLL_MS 500

static int64_t floor_div(int64_t a, int64_t b) { return a / b - (a % b < 0); }

/* What the goggles' clock shows now: UTC seconds and minutes east of UTC. */
static int read_clock(int64_t *utc_s, int *zone_min) {
#ifdef TG_HOST
    char p[TGC_PATH_MAX], text[64];
    long long s;
    tgc_path(p, sizeof p, "/clock");
    if (tgc_read(p, text, sizeof text) < 0 || sscanf(text, "%lld %d", &s, zone_min) != 2) return -1;
    *utc_s = s;
#else
    time_t t = time(NULL);
    struct tm tm;
    tzset();                         /* localtime_r alone may keep the zone from before the set */
    if (!localtime_r(&t, &tm)) return -1;
    *utc_s = t;
    *zone_min = (int)(tm.tm_gmtoff / 60);
#endif
    return 0;
}

/* Year (LE16), month, day, hour, minute, second in local time, then the zone (LE int16), in hex. */
static int make_payload(int64_t utc_s, int zone_min, char out[19]) {
    time_t local = (time_t)(utc_s + zone_min * 60);
    struct tm tm;
    if (!gmtime_r(&local, &tm)) return -1;
    const int y = tm.tm_year + 1900;
    const unsigned z = (uint16_t)(int16_t)zone_min;
    if (y < TG_CLOCK_YEAR_MIN || y > TG_CLOCK_YEAR_MAX) return -1;
    snprintf(out, 19, "%02x%02x%02x%02x%02x%02x%02x%02x%02x", y & 0xff, y >> 8, (tm.tm_mon + 1) & 0xff, tm.tm_mday & 0xff,
             tm.tm_hour & 0xff, tm.tm_min & 0xff, tm.tm_sec & 0xff, z & 0xff, z >> 8);
    return 0;
}

/* The tool prints the answer's bytes on the line after "Resp message, …". -1: no answer. */
static int tool_reply(const char *text) {
    const char *p = strstr(text, "Resp message");
    unsigned v;
    if (!p || !(p = strchr(p, '\n')) || sscanf(p, " %2x", &v) != 1) return -1;
    return (int)v;
}

/* Runs DJI's tool with the payload: TG_CLOCK_OK, or why not. */
static int send_date(const char *payload) {
    char tool[TGC_PATH_MAX], type[8], index[8], set[8], id[8], out[16384];
    tgc_path(tool, sizeof tool, TG_CLOCK_TOOL);
    if (access(tool, X_OK) < 0) {
        tgc_log('E', LOG, "%s: %s", tool, strerror(errno));
        return TG_CLOCK_NOT_SENT;
    }
    snprintf(type, sizeof type, "%d", TG_CLOCK_TARGET & 31);
    snprintf(index, sizeof index, "%d", TG_CLOCK_TARGET >> 5);
    snprintf(set, sizeof set, "%x", TG_CLOCK_CMD_SET);
    snprintf(id, sizeof id, "%x", TG_CLOCK_CMD_ID);
    char *argv[] = { tool, "-S", "test", "-R", "diag", "-g", type, "-t", index, "-s", set, "-c", id,
                     "-a", "40", (char *)payload, NULL };
    int fd[2];
    if (pipe2(fd, O_CLOEXEC) < 0) return TG_CLOCK_NOT_SENT;
    pid_t pid = fork();
    if (pid == 0) {
        prctl(PR_SET_PDEATHSIG, SIGKILL);
        dup2(fd[1], 1);
        dup2(fd[1], 2);
        execv(tool, argv);
        _exit(127);
    }
    close(fd[1]);
    if (pid < 0) { close(fd[0]); return TG_CLOCK_NOT_SENT; }
    size_t len = 0;
    const int64_t end = tgc_mono_ms() + TOOL_MS;
    int done = 0;
    for (;;) {
        const int64_t left = end - tgc_mono_ms();
        struct pollfd p = { fd[0], POLLIN, 0 };
        if (left <= 0) break;
        int r = poll(&p, 1, (int)left);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) break;
        /* the answer comes last: drop the older half when full */
        if (len == sizeof out - 1) { memmove(out, out + len / 2, len - len / 2); len -= len / 2; }
        ssize_t n = read(fd[0], out + len, sizeof out - 1 - len);
        if (n <= 0) { done = 1; break; }
        len += (size_t)n;
    }
    out[len] = 0;
    close(fd[0]);
    if (!done) kill(pid, SIGKILL);
    int st = 0;
    while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
    const int code = tool_reply(out);
    if (code == 0) return TG_CLOCK_OK;
    tgc_log('E', LOG, "answer %d, the tool's status 0x%x%s", code, st, done ? "" : ", timed out");
    if (code > 0) return TG_CLOCK_REFUSED;
    return WIFEXITED(st) && WEXITSTATUS(st) == 127 ? TG_CLOCK_NOT_SENT : TG_CLOCK_UNCONFIRMED;
}

/* One at a time. A lock that cannot be opened stops nobody. */
static int take_turn(void) {
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_HUB_CLOCK_LOCK);
    int fd = open(p, O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    if (fd < 0) return 0;
    for (const int64_t end = tgc_mono_ms() + LOCK_MS; flock(fd, LOCK_EX | LOCK_NB) < 0;) {
        if (errno != EWOULDBLOCK && errno != EINTR) return 0;
        if (tgc_mono_ms() >= end) return -1;
        tgc_sleep_ms(50);
    }
    return 0;                        /* held until this process exits */
}

/* utc_ms was right at at_ms (tgc_mono_ms): waiting, also for the lock, doesn't make it late. */
static int set_clock(int64_t utc_ms, int64_t at_ms, int zone_min) {
    char payload[19];
    int64_t shown_s;
    int shown_zone;
    if (take_turn() < 0) return TG_CLOCK_BUSY;
    if (zone_min == TG_CLOCK_KEEP_ZONE && read_clock(&shown_s, &zone_min) < 0) return TG_CLOCK_NOT_SENT;
    zone_min = zone_min / 60 * 60;   /* the goggles drop the rest */
    const int64_t ahead = utc_ms - at_ms;
    /* the message has whole seconds: it should arrive as one begins, so it leaves a little earlier */
    const int64_t send_ahead = ahead + TG_CLOCK_SEND_LEAD_MS;
    const int64_t next_s = floor_div(tgc_mono_ms() + send_ahead, 1000) + 1;
    if (make_payload(next_s, zone_min, payload) < 0) return TG_CLOCK_BAD_TIME;
    tgc_sleep_ms((int)(next_s * 1000 - (tgc_mono_ms() + send_ahead)));
    const int rc = send_date(payload);
    if (rc != TG_CLOCK_OK) return rc;
    for (int i = 0; i < READ_TRIES; i++) {
        if (i) tgc_sleep_ms(READ_POLL_MS);
        if (read_clock(&shown_s, &shown_zone) < 0) continue;
        const int64_t off = shown_s - floor_div(tgc_mono_ms() + ahead, 1000);
        if (off >= -TG_CLOCK_TOLERANCE_S && off <= TG_CLOCK_TOLERANCE_S && shown_zone == zone_min) {
            tgc_log('I', LOG, "set to %lld, zone %d min", (long long)shown_s, zone_min);
            return TG_CLOCK_OK;
        }
    }
    tgc_log('W', LOG, "accepted, but the goggles show another time or zone");
    return TG_CLOCK_UNCONFIRMED;
}

static int number(const char *s, int64_t *out) {
    char *end;
    errno = 0;
    *out = strtoll(s, &end, 10);
    return *s && !*end && !errno;
}

/* UTC_MS ZONE_MIN|keep [AT_MS] */
int clock_set_cli(int argc, char **argv) {
    const int64_t now = tgc_mono_ms();
    int64_t utc_ms, zone = TG_CLOCK_KEEP_ZONE, at_ms = now;
    int rc = TG_CLOCK_BAD_TIME;
    alarm(GIVE_UP_S);
    if (argc >= 2 && argc <= 3 && number(argv[0], &utc_ms) && utc_ms > 0 && utc_ms < 1LL << 43 &&
        (!strcmp(argv[1], "keep") || (number(argv[1], &zone) && zone >= -TG_CLOCK_ZONE_MAX_MIN && zone <= TG_CLOCK_ZONE_MAX_MIN)) &&
        (argc < 3 || (number(argv[2], &at_ms) && at_ms >= 0 && at_ms <= now)))
        rc = set_clock(utc_ms, at_ms, (int)zone);
    if (rc != TG_CLOCK_OK) tgc_log('E', LOG, "not set: %s", tg_clock_strerror(rc));
    printf("clock: %s\n", tg_clock_strerror(rc));
    fflush(stdout);                  /* main() leaves with _exit */
    return rc;
}
