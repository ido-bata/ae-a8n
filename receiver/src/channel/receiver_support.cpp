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
static wchar_t* RxAbsWideZ(const char* pathZ);
static int RxPathBoundW(const wchar_t* absW);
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
    /* Delete only a path that provably resolves to itself: through a
       junction the delete would land on a foreign object. */
    wchar_t* w = RxAbsWideZ(pathZ);
    BOOL ok;
    if (!w) return -1;
    if (RxPathBoundW(w) != 1)
    {
        free(w);
        return -1;
    }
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

/* UTF-8 path -> absolute wide path ("" on failure). Trailing
   separators are trimmed so "C:\dir\" and "C:\dir" compare equal. */
static wchar_t* RxAbsWideZ(const char* pathZ)
{
    wchar_t* w = RxUtf8ToWideZ(pathZ);
    DWORD n;
    wchar_t* abs;
    size_t len;
    if (!w) return NULL;
    n = GetFullPathNameW(w, 0, NULL, NULL);
    if (n == 0) { free(w); return NULL; }
    abs = (wchar_t*)malloc(((size_t)n + 1) * sizeof(wchar_t));
    if (!abs) { free(w); return NULL; }
    if (GetFullPathNameW(w, n + 1, abs, NULL) == 0)
    {
        free(abs);
        free(w);
        return NULL;
    }
    free(w);
    len = wcslen(abs);
    while (len > 3 && abs[len - 1] == L'\\') abs[--len] = L'\0';
    return abs;
}

/* The kernel's canonical name for an open handle, as a malloc'd
   UTF-16 string with any "\\?\" / "\\?\UNC\" prefix resolved to the
   plain DOS/UNC spelling. NULL on failure. */
static wchar_t* RxHandleFinalPathW(HANDLE h)
{
    DWORD need = GetFinalPathNameByHandleW(h, NULL, 0,
                                         VOLUME_NAME_DOS | FILE_NAME_NORMALIZED);
    wchar_t* buf;
    DWORD n;
    if (need == 0) return NULL;
    buf = (wchar_t*)malloc((size_t)need * sizeof(wchar_t));
    if (!buf) return NULL;
    n = GetFinalPathNameByHandleW(h, buf, need,
                                  VOLUME_NAME_DOS | FILE_NAME_NORMALIZED);
    if (n == 0 || n >= need)
    {
        free(buf);
        return NULL;
    }
    if (wcsncmp(buf, L"\\\\?\\UNC\\", 8) == 0)
    {
        /* \\?\UNC\server\share\x -> \\server\share\x */
        size_t rest = wcslen(buf + 8);
        memmove(buf + 1, buf + 8, (rest + 1) * sizeof(wchar_t));
        buf[0] = L'\\';
        buf[1] = L'\\';
    }
    else if (wcsncmp(buf, L"\\\\?\\", 4) == 0)
    {
        memmove(buf, buf + 4, (wcslen(buf + 4) + 1) * sizeof(wchar_t));
    }
    return buf;
}

/* Does the object behind `h` canonically live at `absW`? 1 = proven
   equal (case-insensitive), 0 = a link/junction redirected it,
   -1 = the kernel would not say — callers treat -1 as refusal. */
static int RxHandlePathEqualsW(HANDLE h, const wchar_t* absW)
{
    wchar_t* final = RxHandleFinalPathW(h);
    int eq;
    if (!final) return -1;
    eq = (_wcsicmp(final, absW) == 0) ? 1 : 0;
    free(final);
    return eq;
}

/* Open `pathW` following reparse points, then prove the resolved
   object is the requested path. Returns 1 bound / 0 redirected /
   -1 missing-or-unproven. */
static int RxVerifyExistingW(const wchar_t* pathW)
{
    HANDLE h = CreateFileW(pathW, FILE_READ_ATTRIBUTES,
                           FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
    int eq;
    if (h == INVALID_HANDLE_VALUE) return -1;
    eq = RxHandlePathEqualsW(h, pathW);
    CloseHandle(h);
    return eq;
}

/* Bind a possibly-nonexistent absolute path to the filesystem: the
   full path when it exists, otherwise its deepest existing ancestor.
   A junction/symlink anywhere in the existing chain makes the
   canonical name differ from the requested one -> 0. Nothing
   provable -> -1; callers must refuse (-1) rather than guess. */
static int RxPathBoundW(const wchar_t* absW)
{
    int r = RxVerifyExistingW(absW);
    if (r != -1) return r;
    {
        wchar_t* tmp = (wchar_t*)malloc((wcslen(absW) + 1) * sizeof(wchar_t));
        if (!tmp) return -1;
        wcscpy(tmp, absW);
        for (;;)
        {
            wchar_t* sep;
            size_t len = wcslen(tmp);
            if (len == 2 && tmp[1] == L':')
            {
                tmp[2] = L'\\';
                tmp[3] = L'\0';
                len = 3;
            }
            if ((len == 3 && tmp[1] == L':' && tmp[2] == L'\\') || len <= 2)
            {
                r = RxVerifyExistingW(tmp);
                free(tmp);
                return r;
            }
            sep = wcsrchr(tmp, L'\\');
            if (!sep || sep == tmp)
            {
                free(tmp);
                return -1;
            }
            *sep = L'\0';
            r = RxVerifyExistingW(tmp);
            if (r != -1)
            {
                free(tmp);
                return r;
            }
        }
    }
}

long RxReadFileBounded(const char* pathZ, char* buf, size_t cap)
{
    wchar_t* w = RxAbsWideZ(pathZ);
    HANDLE h;
    BY_HANDLE_FILE_INFORMATION info;
    DWORD got = 0;
    long n;
    int ok = 1;
    if (!w) return -1;
    /* Follow links, then require the kernel's canonical name to equal
       the requested path: a symlink or junction anywhere in the chain
       resolves elsewhere and is refused before a byte is read. */
    h = CreateFileW(w, GENERIC_READ,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
    if (h == INVALID_HANDLE_VALUE || RxHandlePathEqualsW(h, w) != 1 ||
        !GetFileInformationByHandle(h, &info) ||
        (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0)
    {
        if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
        free(w);
        return -1;
    }
    {
        LARGE_INTEGER size;
        if (!GetFileSizeEx(h, &size) || size.QuadPart < 0 ||
            (unsigned long long)size.QuadPart >= (unsigned long long)cap)
        {
            CloseHandle(h);
            free(w);
            return -1;
        }
        n = (long)size.QuadPart;
    }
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
    free(w);
    if (!ok) return -1;
    buf[n] = '\0';
    return n;
}

int RxWriteFileAtomic(const char* finalPathZ, const char* textZ, size_t len)
{
    wchar_t* wfinal = RxAbsWideZ(finalPathZ);
    wchar_t* wpart = NULL;
    size_t base;
    int attempt;
    if (!wfinal) return -1;
    /* The destination must provably resolve to itself; an unproven
       path is refused rather than written through a possible link. */
    if (RxPathBoundW(wfinal) != 1)
    {
        free(wfinal);
        return -1;
    }
    base = wcslen(wfinal);

    for (attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt++)
    {
        /* Unique staging owned by this call: never a predictable name
           and never a foreign file — CREATE_NEW either makes it ours
           or fails, and only OUR name is ever deleted. */
        static unsigned int s_part_seq = 0;
        unsigned char rnd[4] = {0, 0, 0, 0};
        DWORD rn;
        size_t need;
        rn = (DWORD)BCryptGenRandom(NULL, rnd, sizeof(rnd),
                                    BCRYPT_USE_SYSTEM_PREFERRED_RNG);
        if (rn != 0) rn = 0;
        need = base + 32;
        wpart = (wchar_t*)malloc((need + 1) * sizeof(wchar_t));
        if (!wpart) break;
        _snwprintf(wpart, need + 1,
                   L"%s.part-%lu-%u-%02x%02x%02x%02x", wfinal,
                   (unsigned long)GetCurrentProcessId(),
                   ++s_part_seq,
                   rnd[0], rnd[1], rnd[2], rnd[3]);
        wpart[need] = L'\0';
        {
            HANDLE h = CreateFileW(wpart, GENERIC_WRITE, 0, NULL,
                                   CREATE_NEW,
                                   FILE_ATTRIBUTE_NORMAL |
                                       FILE_FLAG_OPEN_REPARSE_POINT, NULL);
            if (h != INVALID_HANDLE_VALUE)
            {
                size_t off = 0;
                int wok = 1;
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
                    /* Same directory => same volume: the rename is
                       atomic. No COPY_ALLOWED — a cross-volume move
                       would silently break that guarantee. */
                    if (MoveFileExW(wpart, wfinal,
                                    MOVEFILE_REPLACE_EXISTING |
                                        MOVEFILE_WRITE_THROUGH))
                    {
                        free(wpart);
                        free(wfinal);
                        return 0;
                    }
                }
            }
            /* Only ever removes the unique name this call created. */
            DeleteFileW(wpart);
        }
        free(wpart);
        wpart = NULL;
        if (attempt + 1 < PUBLISH_ATTEMPTS) RxSleepMs(PUBLISH_RETRY_US / 1000);
    }
    free(wfinal);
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

/* Trustee classes mirroring the Node verdicts (src/platform/windows/
   acl.ts): the process account, SYSTEM and Administrators are the
   only principals a private channel object may name. */
static int RxAceTrusteeClass(PSID trustee, PSID self)
{
    if (self && EqualSid(trustee, self)) return 1; /* self */
    if (IsWellKnownSid(trustee, WinLocalSystemSid)) return 2; /* SYSTEM */
    if (IsWellKnownSid(trustee, WinBuiltinAdministratorsSid)) return 3; /* Admins */
    return 0; /* foreign */
}

/* Write-ish rights, the C++ twin of the Node READ_ONLY_RIGHTS
   allow-list: anything outside the read-only set — including rights
   this check cannot name — counts as write. */
static int RxAceGrantsWrite(DWORD mask)
{
    const DWORD readOnly =
        FILE_READ_DATA | FILE_READ_EA | FILE_EXECUTE |
        FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE;
    if (mask & (GENERIC_WRITE | GENERIC_ALL)) return 1;
    mask &= ~(GENERIC_READ | GENERIC_EXECUTE);
    return (mask & ~readOnly) != 0;
}

/* ACL verdict on an already-open, path-bound handle. The security
   descriptor is LocalFree'd on every path — this runs on every
   heartbeat, so a leak here is a leak per tick.

   Contract (the safe common denominator of the Node icacls verdicts):
   - the owner must be the process account, SYSTEM or Administrators;
   - every ACE trustee must be one of those three — a foreign DENY or
     audit-scoped grant is refused outright;
   - files (wantDir=0): ANY foreign allow ACE fails, read-only
     included — keyFileAclVerdict's "a reader is a forger";
   - directories (wantDir=1): a foreign allow ACE fails only when it
     grants write-ish rights — channelAclVerdict tolerates foreign
     read-only grants, and this check does the same;
   - ACE types this check does not model (object, callback, resource,
     compound) fail closed.

   Stricter than the Node side in one respect: the object owner is
   verified, which the icacls verdicts do not do. A channel object
   owned by a foreign account is refused even with a clean DACL —
   the receiver goes inert rather than operate on an object it
   cannot fully account for. */
static int RxAclPrivateHandle(HANDLE h, int wantDir)
{
    PSECURITY_DESCRIPTOR sd = NULL;
    PSID owner = NULL;
    PACL dacl = NULL;
    BOOL daclPresent = FALSE;
    BOOL daclDefaulted = FALSE;
    DWORD rc;
    PSID self = NULL;
    DWORD i;
    int ok = 0;

    rc = GetSecurityInfo(h, SE_FILE_OBJECT,
                         OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                         &owner, NULL, &dacl, NULL, &sd);
    if (rc != ERROR_SUCCESS || sd == NULL) goto out;
    if (!GetSecurityDescriptorDacl(sd, &daclPresent, &dacl, &daclDefaulted) ||
        !daclPresent || dacl == NULL)
    {
        goto out; /* no DACL or a NULL DACL is world-accessible */
    }
    if (!RxSelfSid(&self)) goto out;

    /* Owner must be an account this check trusts. */
    if (!owner || RxAceTrusteeClass(owner, self) == 0) goto out;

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
                if (RxAceTrusteeClass((PSID)&ace->SidStart, self) == 0 &&
                    (!wantDir || RxAceGrantsWrite(ace->Mask)))
                {
                    ok = 0;
                }
                break;
            }
            case ACCESS_DENIED_ACE_TYPE:
            {
                ACCESS_DENIED_ACE* ace = (ACCESS_DENIED_ACE*)hdr;
                if (RxAceTrusteeClass((PSID)&ace->SidStart, self) == 0) ok = 0;
                break;
            }
            case SYSTEM_AUDIT_ACE_TYPE:
                break; /* auditing grants nothing */
            default:
                /* Object/callback/compound ACEs carry trustee layouts
                   and semantics this check does not model — refuse. */
                ok = 0;
                break;
        }
    }
out:
    free(self);
    if (sd) LocalFree(sd);
    return ok;
}

int RxPrivatePathOk(const char* pathZ, int wantDir)
{
    wchar_t* w = RxAbsWideZ(pathZ);
    HANDLE h;
    BY_HANDLE_FILE_INFORMATION info;
    int ok = 0;
    if (!w) return 0;
    /* One open, three proofs on the same object: the canonical path
       equals the request (no link redirected us), the attributes match
       the wanted kind, and the DACL/owner pass the verdict. Checking
       by path and then opening by path again would leave a swap
       window; here the verified object IS the inspected object. */
    /* READ_CONTROL is required to read the security descriptor in
       RxAclPrivateHandle; without it GetSecurityInfo fails and every
       object is refused. */
    h = CreateFileW(w, FILE_READ_ATTRIBUTES | READ_CONTROL,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
    if (h == INVALID_HANDLE_VALUE) { free(w); return 0; }
    if (RxHandlePathEqualsW(h, w) != 1) goto out;
    if (!GetFileInformationByHandle(h, &info)) goto out;
    if (wantDir)
    {
        if ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) goto out;
    }
    else
    {
        if ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) goto out;
    }
    ok = RxAclPrivateHandle(h, wantDir);
out:
    CloseHandle(h);
    free(w);
    return ok;
}

long long RxFileMtimeMs(const char* pathZ)
{
    wchar_t* w = RxAbsWideZ(pathZ);
    WIN32_FILE_ATTRIBUTE_DATA data;
    ULARGE_INTEGER ft;
    long long ms;
    if (!w) return -1;
    if (RxPathBoundW(w) != 1 ||
        !GetFileAttributesExW(w, GetFileExInfoStandard, &data))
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
    wchar_t* w = RxAbsWideZ(pathZ);
    WIN32_FILE_ATTRIBUTE_DATA data;
    int ok;
    if (!w) return 0;
    ok = (RxPathBoundW(w) == 1 &&
          GetFileAttributesExW(w, GetFileExInfoStandard, &data) != 0);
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
