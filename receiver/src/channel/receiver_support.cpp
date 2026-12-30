#include "receiver_support.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(_WIN32)
#include <windows.h>
#include <aclapi.h>
#include <bcrypt.h>
#include <process.h>
#include <wchar.h>
#else
#include <fcntl.h>
#include <unistd.h>
#include <dirent.h>
#include <errno.h>
#include <stdint.h>
#include <sys/stat.h>
#include <time.h>
#endif

#define PUBLISH_ATTEMPTS 3
#define PUBLISH_RETRY_US 50000 /* 50 ms */

#if defined(_WIN32)
#define RX_PATH_SEP '\\'
#else
#define RX_PATH_SEP '/'
#endif

void RxJoinPath(char* out, size_t cap, const char* a, const char* b)
{
    size_t an = strlen(a);
    if (an > 0 && (a[an - 1] == '/' || a[an - 1] == '\\'))
    {
        snprintf(out, cap, "%s%s", a, b);
    }
    else
    {
        snprintf(out, cap, "%s%c%s", a, RX_PATH_SEP, b);
    }
    out[cap - 1] = '\0';
}

int RxPathIsAbsolute(const char* pathZ)
{
    if (!pathZ || !pathZ[0]) return 0;
#if defined(_WIN32)
    /* Drive-letter ("C:\" or "C:/") or UNC ("\\\\") spelling. */
    if (pathZ[0] == '\\' && pathZ[1] == '\\') return 1;
    return isalpha((unsigned char)pathZ[0]) && pathZ[1] == ':' &&
           (pathZ[2] == '\\' || pathZ[2] == '/');
#else
    return pathZ[0] == '/';
#endif
}

int RxSelfPid(void)
{
#if defined(_WIN32)
    return (int)_getpid();
#else
    return getpid();
#endif
}

int RxDeletePath(const char* pathZ)
{
#if defined(_WIN32)
    wchar_t* w = RxUtf8ToWideZ(pathZ);
    BOOL ok;
    if (!w) return -1;
    ok = DeleteFileW(w);
    free(w);
    return ok ? 0 : -1;
#else
    return remove(pathZ);
#endif
}

char* RxEnvVar(const char* nameZ)
{
#if defined(_WIN32)
    wchar_t* wname = NULL;
    wchar_t* wval = NULL;
    char* out = NULL;
    wname = RxUtf8ToWideZ(nameZ);
    if (!wname) return NULL;
    wval = _wgetenv(wname);
    free(wname);
    if (!wval) return NULL;
    out = RxWideToUtf8Z(wval);
    return out;
#else
    const char* v = getenv(nameZ);
    char* out;
    size_t n;
    if (!v) return NULL;
    n = strlen(v) + 1;
    out = (char*)malloc(n);
    if (!out) return NULL;
    memcpy(out, v, n);
    return out;
#endif
}

#ifdef _WIN32

wchar_t* RxUtf8ToWideZ(const char* utf8Z)
{
    int n;
    wchar_t* out;
    if (!utf8Z) return NULL;
    n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8Z, -1, NULL, 0);
    if (n <= 0) return NULL;
    out = (wchar_t*)malloc((size_t)n * sizeof(wchar_t));
    if (!out) return NULL;
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8Z, -1, out, n) <= 0)
    {
        free(out);
        return NULL;
    }
    return out;
}

char* RxWideToUtf8Z(const wchar_t* wideZ)
{
    int n;
    char* out;
    if (!wideZ) return NULL;
    n = WideCharToMultiByte(CP_UTF8, 0, wideZ, -1, NULL, 0, NULL, NULL);
    if (n <= 0) return NULL;
    out = (char*)malloc((size_t)n);
    if (!out) return NULL;
    if (WideCharToMultiByte(CP_UTF8, 0, wideZ, -1, out, n, NULL, NULL) <= 0)
    {
        free(out);
        return NULL;
    }
    return out;
}

/* Sleep for `ms`, bounded to the retry window the POSIX path uses. */
static void RxSleepMs(DWORD ms) { Sleep(ms); }

/* A fresh handle to `pathW`, refusing reparse points (symlinks and
   junctions) at open time — the Windows counterpart of O_NOFOLLOW.
   FILE_FLAG_OPEN_REPARSE_POINT opens the link itself, so the
   attribute check below rejects it instead of following it. */
static HANDLE RxOpenFileNoReparse(const wchar_t* pathW, DWORD access, DWORD creation)
{
    HANDLE h = CreateFileW(pathW, access,
                           FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           NULL, creation,
                           FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    BY_HANDLE_FILE_INFORMATION info;
    if (h == INVALID_HANDLE_VALUE) return INVALID_HANDLE_VALUE;
    if (!GetFileInformationByHandle(h, &info) ||
        (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
    {
        CloseHandle(h);
        return INVALID_HANDLE_VALUE;
    }
    return h;
}

long RxReadFileBounded(const char* pathZ, char* buf, size_t cap)
{
    wchar_t* w = RxUtf8ToWideZ(pathZ);
    HANDLE h;
    LARGE_INTEGER size;
    DWORD got = 0;
    long n;
    int ok = 1;
    if (!w) return -1;
    h = RxOpenFileNoReparse(w, GENERIC_READ, OPEN_EXISTING);
    free(w);
    if (h == INVALID_HANDLE_VALUE) return -1;
    if (!GetFileSizeEx(h, &size) || size.QuadPart < 0 ||
        (unsigned long long)size.QuadPart >= (unsigned long long)cap)
    {
        CloseHandle(h);
        return -1;
    }
    n = (long)size.QuadPart;
    {
        size_t off = 0;
        while (off < (size_t)n)
        {
            DWORD chunk = (DWORD)((size_t)n - off);
            if (chunk > 64 * 1024) chunk = 64 * 1024;
            if (!ReadFile(h, buf + off, chunk, &got, NULL) || got == 0)
            {
                ok = 0;
                break;
            }
            off += got;
        }
    }
    CloseHandle(h);
    if (!ok) return -1;
    buf[n] = '\0';
    return n;
}

int RxWriteFileAtomic(const char* finalPathZ, const char* textZ, size_t len)
{
    char part[RX_PATH_MAX];
    size_t base = strlen(finalPathZ);
    int attempt;
    if (base + 6 >= sizeof(part)) return -1;
    memcpy(part, finalPathZ, base);
    memcpy(part + base, ".part", 6);
    part[base + 5] = '\0';

    for (attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt++)
    {
        wchar_t* wpart = RxUtf8ToWideZ(part);
        wchar_t* wfinal = RxUtf8ToWideZ(finalPathZ);
        int wok = 0;
        if (wpart && wfinal)
        {
            /* CREATE_NEW after an explicit delete: the staging file is
               always fresh, so a planted symlink at `part` can never be
               followed or truncated. */
            DeleteFileW(wpart);
            HANDLE h = CreateFileW(wpart, GENERIC_WRITE, 0, NULL,
                                   CREATE_NEW,
                                   FILE_ATTRIBUTE_NORMAL |
                                       FILE_FLAG_OPEN_REPARSE_POINT, NULL);
            if (h != INVALID_HANDLE_VALUE)
            {
                BY_HANDLE_FILE_INFORMATION info;
                size_t off = 0;
                wok = 1;
                if (!GetFileInformationByHandle(h, &info) ||
                    (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
                {
                    wok = 0;
                }
                while (wok && off < len)
                {
                    DWORD chunk = (DWORD)(len - off);
                    DWORD put = 0;
                    if (!WriteFile(h, textZ + off, chunk, &put, NULL) || put == 0)
                    {
                        wok = 0;
                        break;
                    }
                    off += put;
                }
                if (wok && !FlushFileBuffers(h)) wok = 0;
                CloseHandle(h);
                if (wok)
                {
                    /* Same-volume rename is atomic; REPLACE_EXISTING
                       matches rename(2) semantics. WRITE_THROUGH keeps
                       the directory entry durable. */
                    if (MoveFileExW(wpart, wfinal,
                                    MOVEFILE_REPLACE_EXISTING |
                                        MOVEFILE_WRITE_THROUGH |
                                        MOVEFILE_COPY_ALLOWED))
                    {
                        free(wpart);
                        free(wfinal);
                        return 0;
                    }
                }
            }
            DeleteFileW(wpart);
        }
        free(wpart);
        free(wfinal);
        if (attempt + 1 < PUBLISH_ATTEMPTS) RxSleepMs(PUBLISH_RETRY_US / 1000);
    }
    return -1;
}

/* SID of the account this process runs as. */
static int RxSelfSid(PSID* sidOut)
{
    HANDLE tok = NULL;
    DWORD need = 0;
    TOKEN_USER* tu = NULL;
    PSID sid = NULL;
    int ok = 0;
    *sidOut = NULL;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &tok)) return 0;
    GetTokenInformation(tok, TokenUser, NULL, 0, &need);
    if (need > 0)
    {
        tu = (TOKEN_USER*)malloc(need);
        if (tu && GetTokenInformation(tok, TokenUser, tu, need, &need))
        {
            DWORD sidLen = GetLengthSid(tu->User.Sid);
            sid = (PSID)malloc(sidLen);
            if (sid && CopySid(sidLen, sid, tu->User.Sid)) ok = 1;
        }
    }
    free(tu);
    CloseHandle(tok);
    if (!ok)
    {
        free(sid);
        return 0;
    }
    *sidOut = sid;
    return 1;
}

/* One allowed ACE's trustee must be the owner, SYSTEM or
   Administrators — the same property the Node side proves with
   icacls verdicts (src/platform/windows/acl.ts). */
static int RxAceTrusteeOk(PSID trustee, PSID self)
{
    if (EqualSid(trustee, self)) return 1;
    if (IsWellKnownSid(trustee, WinLocalSystemSid)) return 1;
    if (IsWellKnownSid(trustee, WinBuiltinAdministratorsSid)) return 1;
    return 0;
}

static int RxAclPrivate(const wchar_t* pathW)
{
    PSECURITY_DESCRIPTOR sd = NULL;
    PSID owner = NULL;
    PACL dacl = NULL;
    PACL acl = NULL;
    BOOL daclPresent = FALSE;
    BOOL daclDefaulted = FALSE;
    DWORD rc;
    PSID self = NULL;
    DWORD i;
    int ok = 0;

    rc = GetNamedSecurityInfoW(pathW, SE_FILE_OBJECT,
                               OWNER_SECURITY_INFORMATION |
                                   DACL_SECURITY_INFORMATION,
                               &owner, NULL, &acl, NULL, &sd);
    if (rc != ERROR_SUCCESS || sd == NULL || acl == NULL) return 0;
    if (!GetSecurityDescriptorDacl(sd, &daclPresent, &dacl, &daclDefaulted) ||
        !daclPresent || dacl == NULL)
    {
        return 0; /* no DACL or a NULL DACL is world-writable */
    }
    if (!RxSelfSid(&self)) return 0;

    ok = 1;
    for (i = 0; ok && i < dacl->AceCount; i++)
    {
        ACE_HEADER* hdr = NULL;
        if (!GetAce(dacl, i, (void**)&hdr) || hdr == NULL) { ok = 0; break; }
        switch (hdr->AceType)
        {
            case ACCESS_ALLOWED_ACE_TYPE:
            {
                ACCESS_ALLOWED_ACE* ace = (ACCESS_ALLOWED_ACE*)hdr;
                if (!RxAceTrusteeOk((PSID)&ace->SidStart, self)) ok = 0;
                break;
            }
            case ACCESS_ALLOWED_OBJECT_ACE_TYPE:
            {
                ACCESS_ALLOWED_OBJECT_ACE* ace = (ACCESS_ALLOWED_OBJECT_ACE*)hdr;
                if (!RxAceTrusteeOk((PSID)&ace->SidStart, self)) ok = 0;
                break;
            }
            case ACCESS_DENIED_ACE_TYPE:
            case ACCESS_DENIED_OBJECT_ACE_TYPE:
            case SYSTEM_AUDIT_ACE_TYPE:
            case SYSTEM_AUDIT_OBJECT_ACE_TYPE:
                break; /* never grants access */
            default:
                /* Callback/compound/resource ACEs name trustees this
                   check does not model; fail closed. */
                ok = 0;
                break;
        }
    }
    free(self);
    return ok;
}

int RxPrivatePathOk(const char* pathZ, int wantDir)
{
    wchar_t* w = RxUtf8ToWideZ(pathZ);
    WIN32_FILE_ATTRIBUTE_DATA data;
    int ok = 0;
    if (!w) return 0;
    if (!GetFileAttributesExW(w, GetFileExInfoStandard, &data))
    {
        free(w);
        return 0;
    }
    if ((data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
    {
        free(w);
        return 0;
    }
    if (wantDir)
    {
        if ((data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) goto out;
    }
    else
    {
        if ((data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) goto out;
    }
    ok = RxAclPrivate(w);
out:
    free(w);
    return ok;
}

long long RxFileMtimeMs(const char* pathZ)
{
    wchar_t* w = RxUtf8ToWideZ(pathZ);
    WIN32_FILE_ATTRIBUTE_DATA data;
    ULARGE_INTEGER ft;
    long long ms;
    if (!w) return -1;
    if (!GetFileAttributesExW(w, GetFileExInfoStandard, &data))
    {
        free(w);
        return -1;
    }
    free(w);
    ft.LowPart = data.ftLastWriteTime.dwLowDateTime;
    ft.HighPart = data.ftLastWriteTime.dwHighDateTime;
    /* FILETIME is 100 ns since 1601-01-01; epoch offset in ms. */
    ms = (long long)(ft.QuadPart / 10000ULL) - 11644473600000LL;
    return ms;
}

int RxFileExists(const char* pathZ)
{
    wchar_t* w = RxUtf8ToWideZ(pathZ);
    WIN32_FILE_ATTRIBUTE_DATA data;
    int ok;
    if (!w) return 0;
    ok = GetFileAttributesExW(w, GetFileExInfoStandard, &data) != 0;
    free(w);
    return ok;
}

long long RxNowMs(void)
{
    FILETIME ft;
    ULARGE_INTEGER u;
    GetSystemTimePreciseAsFileTime(&ft);
    u.LowPart = ft.dwLowDateTime;
    u.HighPart = ft.dwHighDateTime;
    return (long long)(u.QuadPart / 10000ULL) - 11644473600000LL;
}

void RxMakeInstance(char* out, size_t cap)
{
    long long ms = RxNowMs();
    unsigned char rnd[4] = {0, 0, 0, 0};
    unsigned int r = 0;
    if (BCryptGenRandom(NULL, rnd, sizeof(rnd), BCRYPT_USE_SYSTEM_PREFERRED_RNG) == 0)
        memcpy(&r, rnd, sizeof(r));
    snprintf(out, cap, "r%llx%08x", ms, r);
    out[cap - 1] = '\0';
}

#else /* !_WIN32 — POSIX file ops */

long RxReadFileBounded(const char* pathZ, char* buf, size_t cap)
{
    int fd = open(pathZ, O_RDONLY | O_NOFOLLOW);
    struct stat st;
    long n;
    if (fd < 0) return -1;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) { close(fd); return -1; }
    if (st.st_size < 0 || (unsigned long long)st.st_size >= (unsigned long long)cap) { close(fd); return -1; }
    n = (long)read(fd, buf, (size_t)st.st_size);
    close(fd);
    if (n != st.st_size) return -1;
    buf[n] = '\0';
    return n;
}

int RxWriteFileAtomic(const char* finalPathZ, const char* textZ, size_t len)
{
    char part[RX_PATH_MAX];
    size_t base = strlen(finalPathZ);
    int attempt;
    if (base + 6 >= sizeof(part)) return -1;
    memcpy(part, finalPathZ, base);
    memcpy(part + base, ".part", 6);
    part[base + 5] = '\0';

    for (attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt++)
    {
        int fd = open(part, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0600);
        if (fd >= 0)
        {
            size_t off = 0;
            int wok = 1;
            while (off < len)
            {
                ssize_t w = write(fd, textZ + off, len - off);
                if (w <= 0) { wok = 0; break; }
                off += (size_t)w;
            }
            if (fsync(fd) != 0) wok = 0;
            close(fd);
            if (wok && rename(part, finalPathZ) == 0)
                return 0;
        }
        remove(part);
        if (attempt + 1 < PUBLISH_ATTEMPTS) usleep(PUBLISH_RETRY_US);
    }
    return -1;
}

int RxPrivatePathOk(const char* pathZ, int wantDir)
{
    struct stat st;
    if (lstat(pathZ, &st) != 0) return 0;
    if (S_ISLNK(st.st_mode)) return 0;
    if (wantDir ? !S_ISDIR(st.st_mode) : !S_ISREG(st.st_mode)) return 0;
    if ((st.st_mode & 077) != 0) return 0;
    return 1;
}

long long RxFileMtimeMs(const char* pathZ)
{
    struct stat st;
    if (lstat(pathZ, &st) != 0) return -1;
#if defined(__APPLE__)
    return (long long)st.st_mtimespec.tv_sec * 1000LL +
           (long long)st.st_mtimespec.tv_nsec / 1000000LL;
#elif defined(__linux__)
    return (long long)st.st_mtim.tv_sec * 1000LL +
           (long long)st.st_mtim.tv_nsec / 1000000LL;
#else
    return (long long)st.st_mtime * 1000LL;
#endif
}

int RxFileExists(const char* pathZ)
{
    struct stat st;
    return lstat(pathZ, &st) == 0;
}

long long RxNowMs(void)
{
    struct timespec ts;
#if defined(__APPLE__) || defined(__linux__)
    clock_gettime(CLOCK_REALTIME, &ts);
    return (long long)ts.tv_sec * 1000LL + ts.tv_nsec / 1000000LL;
#else
    return (long long)time(NULL) * 1000LL;
#endif
}

void RxMakeInstance(char* out, size_t cap)
{
    long long ms = RxNowMs();
    unsigned int r;
#if defined(__APPLE__)
    r = arc4random();
#else
    r = (unsigned int)rand();
#endif
    snprintf(out, cap, "r%llx%08x", ms, r);
    out[cap - 1] = '\0';
}

#endif /* _WIN32 */

int RxReqIdOk(const char* idZ, size_t len)
{
    size_t i;
    if (len == 0 || len > RX_REQ_ID_MAX) return 0;
    if (!(isalnum((unsigned char)idZ[0]))) return 0;
    for (i = 1; i < len; i++)
    {
        char c = idZ[i];
        if (!(isalnum((unsigned char)c) || c == '.' || c == '_' || c == '-')) return 0;
    }
    return 1;
}

int RxChannelIdOk(const char* idZ, size_t len)
{
    size_t i;
    if (len == 0 || len > RX_CHANNEL_ID_MAX) return 0;
    for (i = 0; i < len; i++)
    {
        unsigned char c = (unsigned char)idZ[i];
        if (!(isalnum(c) || c == '.' || c == '_' || c == '-')) return 0;
    }
    return 1;
}

int RxTokenOk(const char* tokZ, size_t len)
{
    size_t i;
    if (len != RX_TOKEN_LEN) return 0;
    for (i = 0; i < len; i++)
        if (!((tokZ[i] >= '0' && tokZ[i] <= '9') || (tokZ[i] >= 'a' && tokZ[i] <= 'f')))
            return 0;
    return 1;
}

void RxJsonEscape(char* out, size_t cap, const char* inZ)
{
    size_t o = 0;
    const unsigned char* s = (const unsigned char*)inZ;
    while (*s && o + 8 < cap)
    {
        unsigned char c = *s++;
        if (c == '"' || c == '\\') { out[o++] = '\\'; out[o++] = (char)c; }
        else if (c == '\n') { out[o++] = '\\'; out[o++] = 'n'; }
        else if (c == '\r') { out[o++] = '\\'; out[o++] = 'r'; }
        else if (c == '\t') { out[o++] = '\\'; out[o++] = 't'; }
        else if (c < 0x20) { o += (size_t)snprintf(out + o, cap - o, "\\u%04x", c); }
        else out[o++] = (char)c;
    }
    out[o] = '\0';
}

void RxJBInit(RxJBuf* b, char* buf, size_t cap)
{
    b->cur = buf;
    b->left = cap;
    b->of = 0;
}
void RxJBPut(RxJBuf* b, const char* s)
{
    size_t n = strlen(s);
    if (n >= b->left) { b->of = 1; b->left = 0; return; }
    memcpy(b->cur, s, n);
    b->cur += n;
    b->left -= n;
}
void RxJBPutc(RxJBuf* b, char c)
{
    if (b->left < 2) { b->of = 1; return; }
    *b->cur++ = c;
    b->left--;
}
void RxJBNum(RxJBuf* b, long v)
{
    char t[24];
    snprintf(t, sizeof(t), "%ld", v);
    RxJBPut(b, t);
}
void RxJBEsc(RxJBuf* b, const char* s)
{
    const unsigned char* u = (const unsigned char*)s;
    while (*u)
    {
        unsigned char c = *u++;
        if (c == '"' || c == '\\') { RxJBPutc(b, '\\'); RxJBPutc(b, (char)c); }
        else if (c == '\n') RxJBPut(b, "\\n");
        else if (c == '\r') RxJBPut(b, "\\r");
        else if (c == '\t') RxJBPut(b, "\\t");
        else if (c < 0x20)
        {
            char t[8];
            snprintf(t, sizeof(t), "\\u%04x", c);
            RxJBPut(b, t);
        }
        else RxJBPutc(b, (char)c);
    }
}

int RxJStr(JVal* v, const char* key, char* dst, size_t cap)
{
    JVal* f;
    size_t n;
    if (!v || v->kind != JK_OBJ) return 0;
    f = JGet(v, key);
    if (!f || f->kind != JK_STR) return 0;
    n = f->slen;
    if (n + 1 > cap) return 0;
    memcpy(dst, f->str, n);
    dst[n] = '\0';
    return 1;
}

int RxJNum(JVal* v, const char* key, double* out)
{
    JVal* f;
    if (!v || v->kind != JK_OBJ || !out) return 0;
    f = JGet(v, key);
    if (!f || f->kind != JK_NUM) return 0;
    *out = f->num;
    return 1;
}
