#include "receiver_state.h"

#include <AE_GeneralPlug.h>

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(_WIN32)
#include <windows.h>
#else
#include <sys/stat.h>
#include <unistd.h>

#include <limits.h>
#include <dlfcn.h>
#include <sys/sysctl.h>
#include <sys/types.h>
#endif

#include "build_identity.h"
#include "channel/receiver_sha256.h"

#define RX_SEEN_IDS 64
#define RX_SEEN_ID_LEN (RX_REQ_ID_MAX + 1)
#define RX_STATE_EVERY_MS 500
#define RX_CHANNEL_JSON_MAX 16384
/* channel.json `target.startedAt` is process-start precision the
   census can prove (whole seconds from `ps lstart`, or the Windows
   creation time the Node census reports); the plug-in's own start
   time comes from the kernel with sub-second resolution, so identity
   is judged within this window. Windows additionally carries
   `target.identity` — the canonical unix-µs creation time — which is
   compared exactly when present (#761). */
#define RX_TARGET_START_TOLERANCE_MS 2000
#define RX_LOG_SUBSYSTEM "ae-a8n"
#define RX_LOG_EVENT "receiver"

static char s_root[RX_PATH_MAX];       /* "" = disabled */
static char s_instance[80];
static char s_channel[RX_CHANNEL_ID_MAX + 1];
static char s_token[RX_TOKEN_LEN + 1];
static char s_ae_version[48];
static int s_active = 0;
static long long s_activated_ms = 0;
static long long s_last_heartbeat_ms = 0;
static long s_ticks = 0;
static char s_seen[RX_SEEN_IDS][RX_SEEN_ID_LEN];
static int s_seen_count = 0;
static int s_priv_logged = 0;
static int s_misc_logged = 0;
static char s_build_sha[65];
static int s_build_sha_tried = 0;

#ifdef _WIN32
/* SHA-256 of this plug-in's own module, computed once. The Node
   side compares it against the artifact manifest the Windows build
   emitted — mutual attestation that the answering plug-in is the
   artifact the driver expects (#729). All-zero output means the hash
   failed (the helper zero-fills on I/O error) and the field is
   omitted.

   The path comes from GetModuleHandleEx on this function's own
   address — the HMODULE of the .aex this code was loaded from —
   then GetModuleFileNameW, the Windows counterpart of dladdr(). */
static const char* SelfBuildSha256(void)
{
    HMODULE mod = NULL;
    DWORD need = MAX_PATH;
    wchar_t* wpath = NULL;
    char* pathZ = NULL;
    size_t i;
    int nonzero = 0;

    if (s_build_sha_tried) return s_build_sha[0] ? s_build_sha : NULL;
    s_build_sha_tried = 1;
    s_build_sha[0] = '\0';
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
                                GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                            (LPCWSTR)&SelfBuildSha256, &mod) ||
        mod == NULL)
    {
        return NULL;
    }
    for (;;)
    {
        DWORD n;
        wpath = (wchar_t*)realloc(wpath, (size_t)need * sizeof(wchar_t));
        if (!wpath) return NULL;
        n = GetModuleFileNameW(mod, wpath, need);
        if (n == 0) { free(wpath); return NULL; }
        /* A truncated name returns the buffer size, not the length. */
        if (n < need) break;
        need *= 2;
        if (need > 65536) { free(wpath); return NULL; }
    }
    pathZ = RxWideToUtf8Z(wpath);
    free(wpath);
    if (!pathZ) return NULL;
    ReceiverSha256FileHex(pathZ, s_build_sha);
    free(pathZ);
    for (i = 0; i < 64; i++)
    {
        if (s_build_sha[i] != '0') { nonzero = 1; break; }
    }
    if (!nonzero)
    {
        s_build_sha[0] = '\0';
        return NULL;
    }
    return s_build_sha;
}
#else
/* SHA-256 of this plug-in's executable, computed once. The Node side
   compares it against the artifact manifest build.sh emitted — mutual
   attestation that the answering plug-in is the artifact the driver
   expects (#729). All-zero output means the hash failed (the helper
   zero-fills on I/O error) and the field is omitted.

   The path comes from dladdr() on this function's own address, NOT
   _NSGetExecutablePath(): inside a dlopen'd bundle the latter names
   the host process's main executable (After Effects itself), which
   made the digest attest the wrong binary (#737). dli_fname is the
   Mach-O image this code was loaded from — the plug-in's
   Contents/MacOS executable. */
static const char* SelfBuildSha256(void)
{
    Dl_info info;
    char resolved[PATH_MAX];
    size_t i;
    int nonzero = 0;

    if (s_build_sha_tried) return s_build_sha[0] ? s_build_sha : NULL;
    s_build_sha_tried = 1;
    s_build_sha[0] = '\0';
    memset(&info, 0, sizeof(info));
    if (dladdr((const void*)&SelfBuildSha256, &info) == 0) return NULL;
    if (!info.dli_fname || !realpath(info.dli_fname, resolved)) return NULL;
    ReceiverSha256FileHex(resolved, s_build_sha);
    for (i = 0; i < 64; i++)
    {
        if (s_build_sha[i] != '0') { nonzero = 1; break; }
    }
    if (!nonzero)
    {
        s_build_sha[0] = '\0';
        return NULL;
    }
    return s_build_sha;
}
#endif

static void LogOnce(int* flagP, struct AEGP_UtilitySuite6* utilP, const char* msgZ)
{
    if (!*flagP)
    {
        *flagP = 1;
        RxStateLog(utilP, msgZ);
    }
}

void RxStateLog(struct AEGP_UtilitySuite6* utilP, const char* msgZ)
{
    if (utilP && utilP->AEGP_WriteToDebugLog)
        utilP->AEGP_WriteToDebugLog(RX_LOG_SUBSYSTEM, RX_LOG_EVENT, msgZ);
}

void RxStateLogf(struct AEGP_UtilitySuite6* utilP, const char* fmtZ, ...)
{
    char buf[512];
    va_list ap;
    va_start(ap, fmtZ);
    vsnprintf(buf, sizeof(buf), fmtZ, ap);
    va_end(ap);
    buf[sizeof(buf) - 1] = '\0';
    RxStateLog(utilP, buf);
}

#ifdef _WIN32
/* Per-user profile root for the default channel: %USERPROFILE%,
   with HOME as a fallback for shells that set it. */
static const char* HomeDir(void)
{
    static char cached[RX_PATH_MAX];
    char* v;
    if (cached[0]) return cached;
    v = RxEnvVar("USERPROFILE");
    if (!v) v = RxEnvVar("HOME");
    if (v && RxPathIsAbsolute(v) && strlen(v) < sizeof(cached))
    {
        strncpy(cached, v, sizeof(cached) - 1);
        cached[sizeof(cached) - 1] = '\0';
    }
    free(v);
    return cached[0] ? cached : NULL;
}

/* This process's start time in epoch ms, from the kernel's own
   record (GetProcessTimes creation time). Returns -1 when the OS
   will not say — callers treat that as "cannot prove identity". */
static long long SelfStartTimeMs(void)
{
    FILETIME created, exited, kernel, user;
    ULARGE_INTEGER ft;
    if (!GetProcessTimes(GetCurrentProcess(), &created, &exited,
                         &kernel, &user))
    {
        return -1;
    }
    ft.LowPart = created.dwLowDateTime;
    ft.HighPart = created.dwHighDateTime;
    return (long long)(ft.QuadPart / 10000ULL) - 11644473600000LL;
}

/* This process's canonical creation identity: unix epoch
   microseconds as a decimal string — the same value the Node census
   derives from CIM CreationDate ticks (`windowsCreationIdentityUs`,
   #761). GetProcessTimes is the same kernel record CIM reads, and
   measured on uuu-win the two floor to the same µs. Exact string
   equality is the identity proof: a recycled pid can never satisfy
   it. Returns 0 when the OS will not say — callers fail closed. */
static int SelfCreationIdentityUs(char* out, size_t cap)
{
    FILETIME created, exited, kernel, user;
    ULARGE_INTEGER ft;
    unsigned long long unix100ns;
    int n;
    if (!GetProcessTimes(GetCurrentProcess(), &created, &exited,
                         &kernel, &user))
    {
        return 0;
    }
    ft.LowPart = created.dwLowDateTime;
    ft.HighPart = created.dwHighDateTime;
    /* FILETIME counts 100 ns since 1601-01-01; 116444736000000000 of
       those units is the unix epoch. Integer division floors to µs,
       matching the Node side's BigInt quotient exactly. */
    unix100ns = ft.QuadPart - 116444736000000000ULL;
    n = snprintf(out, cap, "%llu", unix100ns / 10ULL);
    return n > 0 && (size_t)n < cap;
}
#else
static const char* HomeDir(void)
{
    const char* home = getenv("HOME");
    if (home && home[0] == '/') return home;
    return NULL;
}

/* This process's start time in epoch ms, from the kernel's own record
   (KERN_PROC_PID → kp_proc.p_starttime). Returns -1 when the kernel
   will not say — callers treat that as "cannot prove identity". */
static long long SelfStartTimeMs(void)
{
    int mib[4];
    struct kinfo_proc kp;
    size_t len = sizeof(kp);

    mib[0] = CTL_KERN;
    mib[1] = KERN_PROC;
    mib[2] = KERN_PROC_PID;
    mib[3] = (int)getpid();
    memset(&kp, 0, sizeof(kp));
    if (sysctl(mib, 4, &kp, &len, NULL, 0) != 0) return -1;
    if (len < sizeof(kp)) return -1;
    return (long long)kp.kp_proc.p_starttime.tv_sec * 1000 +
           (long long)kp.kp_proc.p_starttime.tv_usec / 1000;
}
#endif

int RxStateConfigure(const char* overrideRoot)
{
    const char* root = overrideRoot;
    char fallback[RX_PATH_MAX];
    memset(s_root, 0, sizeof(s_root));
    s_instance[0] = '\0';
    s_channel[0] = '\0';
    s_token[0] = '\0';
    s_ae_version[0] = '\0';
    s_active = 0;
    s_activated_ms = 0;
    s_last_heartbeat_ms = 0;
    s_ticks = 0;
    s_seen_count = 0;
    memset(s_seen, 0, sizeof(s_seen));
    s_priv_logged = 0;
    s_misc_logged = 0;

    if (!root || !root[0])
    {
        const char* home = HomeDir();
        if (!home) return 0;
        {
            char base[RX_PATH_MAX];
            RxJoinPath(base, sizeof(base), home, ".ae-a8n");
            RxJoinPath(fallback, sizeof(fallback), base, "receiver");
        }
        root = fallback;
    }
    if (!RxPathIsAbsolute(root) || strlen(root) >= sizeof(s_root) - 8) return 0;
    strncpy(s_root, root, sizeof(s_root) - 1);
    s_root[sizeof(s_root) - 1] = '\0';
    RxMakeInstance(s_instance, sizeof(s_instance));
    return 1;
}

const char* RxStateRoot(void) { return s_root; }
const char* RxStateInstance(void) { return s_instance; }
const char* RxStateChannel(void) { return s_channel; }
const char* RxStateToken(void) { return s_token; }

int RxStateSeenBefore(const char* idZ)
{
    int i;
    for (i = 0; i < s_seen_count; i++)
        if (strcmp(s_seen[i], idZ) == 0) return 1;
    return 0;
}

void RxStateSeenAdd(const char* idZ)
{
    if (s_seen_count < RX_SEEN_IDS)
    {
        strncpy(s_seen[s_seen_count], idZ, RX_SEEN_ID_LEN - 1);
        s_seen[s_seen_count][RX_SEEN_ID_LEN - 1] = '\0';
        s_seen_count++;
        return;
    }
    /* ring: drop the oldest */
    memmove(s_seen[0], s_seen[1], sizeof(s_seen[0]) * (RX_SEEN_IDS - 1));
    strncpy(s_seen[RX_SEEN_IDS - 1], idZ, RX_SEEN_ID_LEN - 1);
    s_seen[RX_SEEN_IDS - 1][RX_SEEN_ID_LEN - 1] = '\0';
}

/* Read + validate channel.json for this tick. Fills s_channel/s_token
   and returns 1, or clears them and returns 0. */
static int PollChannelJson(struct AEGP_UtilitySuite6* utilP)
{
    char path[RX_PATH_MAX];
    char buf[RX_CHANNEL_JSON_MAX + 1];
    char channel[RX_CHANNEL_ID_MAX + 1];
    char token[RX_TOKEN_LEN + 1];
    char vstr[16];
    JVal* doc;
    JVal* fv;
    JVal* revoked;
    double generation = 0;
    long n;

    s_channel[0] = '\0';
    s_token[0] = '\0';

    if (!s_root[0]) return 0;
    if (!RxPrivatePathOk(s_root, 1))
    {
        LogOnce(&s_priv_logged, utilP, "receiver.error: channel root failed privacy check");
        return 0;
    }
    RxJoinPath(path, sizeof(path), s_root, "channel.json");
    if (!RxPrivatePathOk(path, 0)) return 0;
    n = RxReadFileBounded(path, buf, sizeof(buf));
    if (n <= 0) return 0;

    doc = JParseDoc(buf, (size_t)n);
    if (!doc) return 0;

    /* v must be the number 1. */
    fv = JGet(doc, "v");
    if (!fv || fv->kind != JK_NUM || fv->num != 1.0)
    {
        JFree(doc);
        return 0;
    }
    revoked = JGet(doc, "revoked");
    if (revoked && revoked->kind == JK_TRUE)
    {
        JFree(doc);
        return 0;
    }
    if (!RxJStr(doc, "channel", channel, sizeof(channel)) ||
        !RxChannelIdOk(channel, strlen(channel)))
    {
        JFree(doc);
        return 0;
    }
    if (!RxJStr(doc, "token", token, sizeof(token)) ||
        !RxTokenOk(token, strlen(token)))
    {
        JFree(doc);
        return 0;
    }
    /* Target binding (#746): channel.json must name THIS process —
       pid plus start time — or the receiver stays inert. An absent
       or mismatched target is the contract that keeps a plug-in in
       an unrelated After Effects (general launch, another version,
       another instance, a stale channel) from ever heartbeating or
       claiming. The plug-in's pid IS the host AE's pid. */
    {
        JVal* target = JGet(doc, "target");
        JVal* tpid;
        JVal* tstart;
        long long selfStart;
        if (!target || target->kind != JK_OBJ)
        {
            JFree(doc);
            return 0;
        }
        tpid = JGet(target, "pid");
        tstart = JGet(target, "startedAt");
        if (!tpid || tpid->kind != JK_NUM || tpid->num != (double)RxSelfPid() ||
            !tstart || tstart->kind != JK_NUM)
        {
            JFree(doc);
            return 0;
        }
        /* Canonical identity (#761): when channel.json carries
           `target.identity` the match is exact — the unix-µs
           creation time the Node census read from CIM and this
           process recomputes from GetProcessTimes. A present-but-
           mismatched identity is a different process generation
           (recycled pid) and stays inert — it must NOT fall back to
           the startedAt tolerance. An absent identity keeps the
           tolerance for channels written by older Node sides. */
        int identityDecided = 0;
#ifdef _WIN32
        {
            char want[48];
            char selfId[48];
            if (RxJStr(target, "identity", want, sizeof(want)))
            {
                identityDecided = 1;
                if (!SelfCreationIdentityUs(selfId, sizeof(selfId)) ||
                    strcmp(want, selfId) != 0)
                {
                    JFree(doc);
                    return 0;
                }
            }
        }
#endif
        if (!identityDecided)
        {
            selfStart = SelfStartTimeMs();
            if (selfStart < 0 ||
                (selfStart > (long long)tstart->num
                     ? selfStart - (long long)tstart->num
                     : (long long)tstart->num - selfStart) >
                    RX_TARGET_START_TOLERANCE_MS)
            {
                JFree(doc);
                return 0;
            }
        }
    }
    (void)generation; /* generation is Node-side bookkeeping; the token already rotates per launch */
    (void)vstr;

    strncpy(s_channel, channel, sizeof(s_channel) - 1);
    s_channel[sizeof(s_channel) - 1] = '\0';
    strncpy(s_token, token, sizeof(s_token) - 1);
    s_token[sizeof(s_token) - 1] = '\0';
    JFree(doc);
    return 1;
}

static void WriteHeartbeat(struct AEGP_UtilitySuite6* utilP, long plugin_id)
{
    char path[RX_PATH_MAX];
    char doc[2048];
    size_t o = 0;
    long long now = RxNowMs();
    char escInstance[160];
    char escChannel[96];
    char escVersion[64];
    char escPlugin[64];
    char escArch[32];
    const char* build_sha;

    RxJsonEscape(escInstance, sizeof(escInstance), s_instance);
    RxJsonEscape(escChannel, sizeof(escChannel), s_channel);
    RxJsonEscape(escVersion, sizeof(escVersion), s_ae_version);
    RxJsonEscape(escPlugin, sizeof(escPlugin), RX_PLUGIN_VERSION);
    RxJsonEscape(escArch, sizeof(escArch), RX_BUILD_ARCH);
    build_sha = SelfBuildSha256();

    o = 0;
    o += (size_t)snprintf(doc + o, sizeof(doc) - o,
        "{\"v\":1,\"kind\":\"in-ae-receiver\",\"protocol\":1,"
        "\"instance\":\"");
    o += (size_t)snprintf(doc + o, sizeof(doc) - o, "%s", escInstance);
    o += (size_t)snprintf(doc + o, sizeof(doc) - o, "\",\"channel\":\"");
    o += (size_t)snprintf(doc + o, sizeof(doc) - o, "%s", escChannel);
    o += (size_t)snprintf(doc + o, sizeof(doc) - o, "\",\"pluginId\":%ld", (long)plugin_id);
    if (s_ae_version[0])
        o += (size_t)snprintf(doc + o, sizeof(doc) - o, ",\"aeVersion\":\"");
    if (s_ae_version[0])
        o += (size_t)snprintf(doc + o, sizeof(doc) - o, "%s\"", escVersion);
    o += (size_t)snprintf(doc + o, sizeof(doc) - o,
        ",\"pluginVersion\":\"%s\",\"arch\":\"%s\"",
        escPlugin, escArch);
    if (build_sha)
        o += (size_t)snprintf(doc + o, sizeof(doc) - o,
            ",\"buildSha256\":\"%s\"", build_sha);
    o += (size_t)snprintf(doc + o, sizeof(doc) - o,
        ",\"pid\":%ld,\"activatedAt\":%lld,\"lastTick\":%lld,\"pollMs\":%d}",
        (long)RxSelfPid(), s_activated_ms, now, 100);
    doc[sizeof(doc) - 1] = '\0';

    RxJoinPath(path, sizeof(path), s_root, "state.json");
    if (RxWriteFileAtomic(path, doc, strlen(doc)) != 0)
    {
        LogOnce(&s_misc_logged, utilP, "receiver.error: state.json publish failed");
    }
    s_last_heartbeat_ms = now;
}

int RxStatePollChannel(struct AEGP_UtilitySuite6* utilP,
                       long plugin_id,
                       const char* aeVersionZ)
{
    int active;
    long long now;
    s_ticks++;
    if (aeVersionZ && aeVersionZ[0] && !s_ae_version[0])
    {
        strncpy(s_ae_version, aeVersionZ, sizeof(s_ae_version) - 1);
        s_ae_version[sizeof(s_ae_version) - 1] = '\0';
    }
    active = PollChannelJson(utilP);
    now = RxNowMs();
    if (active)
    {
        if (!s_active) s_activated_ms = now;
        s_active = 1;
        if (now - s_last_heartbeat_ms >= RX_STATE_EVERY_MS || s_last_heartbeat_ms == 0)
            WriteHeartbeat(utilP, plugin_id);
    }
    else
    {
        s_active = 0;
        /* Leave the last heartbeat in place: its lastTick going stale is
           the revocation signal the Node side reads. Removing it would
           make "revoked" indistinguishable from "never loaded". */
    }
    return active;
}
