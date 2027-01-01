#include "receiver_job.h"

#include <AE_GeneralPlug.h>

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(_WIN32)
#include <windows.h>
#include <wchar.h>
#else
#include <dirent.h>
#endif

#include "channel/receiver_sha256.h"
#include "channel/receiver_state.h"
#include "channel/receiver_suites.h"
#include "channel/receiver_support.h"

#define RX_JOB_SUFFIX ".job.json"
#define RX_STATE_SUFFIX ".state.json"
#define RX_MAX_JOBS_SCAN 64
#define RX_JOB_NAME_MAX (RX_REQ_ID_MAX + sizeof(RX_JOB_SUFFIX))
#define RX_STATE_DOC_MAX 2048
#define RX_SCRIPT_FIELD_MAX (RX_SCRIPT_MAX + 1)
#define RX_PATH_FIELD_MAX (RX_PATH_MAX + 1)
#define RX_METHOD_MAX 256
#define RX_REASON_MAX 96

/* outbox/<id>.state.json */
static void StatePath(char* out, size_t cap, const char* idZ)
{
    char name[RX_JOB_NAME_MAX + 8];
    char dir[RX_PATH_MAX];
    snprintf(name, sizeof(name), "%s%s", idZ, RX_STATE_SUFFIX);
    name[sizeof(name) - 1] = '\0';
    RxJoinPath(dir, sizeof(dir), RxStateRoot(), "outbox");
    RxJoinPath(out, cap, dir, name);
}

static int StateExists(const char* idZ)
{
    char path[RX_PATH_MAX];
    StatePath(path, sizeof(path), idZ);
    return RxFileExists(path);
}

static void WriteState(struct AEGP_UtilitySuite6* utilP,
                       const char* idZ,
                       const char* stateZ,
                       const char* reasonZ,
                       long executeErr,
                       int hasExecuteErr)
{
    char path[RX_PATH_MAX];
    char doc[RX_STATE_DOC_MAX];
    char escId[RX_REQ_ID_MAX * 2 + 8];
    char escChannel[RX_CHANNEL_ID_MAX * 2 + 8];
    char escReason[RX_REASON_MAX * 2 + 8];
    size_t o = 0;

    RxJsonEscape(escId, sizeof(escId), idZ);
    escReason[0] = '\0';
    if (reasonZ && reasonZ[0]) RxJsonEscape(escReason, sizeof(escReason), reasonZ);
    RxJsonEscape(escChannel, sizeof(escChannel), RxStateChannel());

    StatePath(path, sizeof(path), idZ);
    o = 0;
    o += (size_t)snprintf(doc + o, sizeof(doc) - o,
        "{\"v\":1,\"id\":\"");
    o += (size_t)snprintf(doc + o, sizeof(doc) - o, "%s", escId);
    o += (size_t)snprintf(doc + o, sizeof(doc) - o,
        "\",\"channel\":\"");
    o += (size_t)snprintf(doc + o, sizeof(doc) - o, "%s", escChannel);
    o += (size_t)snprintf(doc + o, sizeof(doc) - o, "\",\"state\":\"");
    o += (size_t)snprintf(doc + o, sizeof(doc) - o, "%s\"", stateZ);
    if (escReason[0])
        o += (size_t)snprintf(doc + o, sizeof(doc) - o, ",\"reason\":\"");
    if (escReason[0])
        o += (size_t)snprintf(doc + o, sizeof(doc) - o, "%s\"", escReason);
    o += (size_t)snprintf(doc + o, sizeof(doc) - o, ",\"at\":%lld", RxNowMs());
    if (hasExecuteErr)
        o += (size_t)snprintf(doc + o, sizeof(doc) - o, ",\"executeErr\":%ld", executeErr);
    o += (size_t)snprintf(doc + o, sizeof(doc) - o, "}");
    doc[sizeof(doc) - 1] = '\0';
    if (RxWriteFileAtomic(path, doc, strlen(doc)) != 0)
    {
        RxStateLogf(utilP, "receiver.error: state publish failed for %s", idZ);
    }
}

/* The result contract the driver polls: a ResultEnvelope at
   resultPath. The entry script writes it on every handled outcome;
   this fallback covers the cases where ExecuteScript itself failed
   or the script produced no file at all. */
static void EnsureResult(struct AEGP_UtilitySuite6* utilP,
                         const char* idZ,
                         const char* resultPathZ,
                         long executeErr,
                         const char* scriptErrorZ)
{
    if (RxFileExists(resultPathZ)) return;
    {
        char doc[RX_STATE_DOC_MAX + 1024];
        char escId[RX_REQ_ID_MAX * 2 + 8];
        char escMsg[768];
        size_t o = 0;
        const char* detail = scriptErrorZ && scriptErrorZ[0]
            ? scriptErrorZ : "the receiver could not produce a result";
        /* truncate detail for the envelope */
        {
            size_t dl = strlen(detail);
            char tmp[700];
            if (dl > sizeof(tmp) - 1) dl = sizeof(tmp) - 1;
            memcpy(tmp, detail, dl);
            tmp[dl] = '\0';
            RxJsonEscape(escMsg, sizeof(escMsg), tmp);
        }
        RxJsonEscape(escId, sizeof(escId), idZ);
        o = 0;
        o += (size_t)snprintf(doc + o, sizeof(doc) - o,
            "{\"v\":1,\"id\":\"");
        o += (size_t)snprintf(doc + o, sizeof(doc) - o, "%s", escId);
        o += (size_t)snprintf(doc + o, sizeof(doc) - o,
            "\",\"ok\":false,\"durationMs\":0,\"error\":{\"name\":\"A8NReceiverError\",\"message\":\"");
        o += (size_t)snprintf(doc + o, sizeof(doc) - o, "%s", escMsg);
        o += (size_t)snprintf(doc + o, sizeof(doc) - o,
            "\",\"receiverExecuteErr\":%ld}}", executeErr);
        doc[sizeof(doc) - 1] = '\0';
        if (RxWriteFileAtomic(resultPathZ, doc, strlen(doc)) != 0)
        {
            RxStateLogf(utilP, "receiver.error: fallback result publish failed for %s", idZ);
        }
    }
}

/* Validate one parsed job document against the bound channel.
   Fills caller buffers; returns 1 on success. */
static int ValidateJob(JVal* doc,
                       const char* fileIdZ,
                       char* idOut, size_t idCap,
                       char* methodOut, size_t methodCap,
                       double* expiresAt,
                       char** scriptOut, size_t* scriptLen,
                       char* shaOut, size_t shaCap,
                       char* resultPathOut, size_t resultPathCap,
                       const char** refuseReason)
{
    JVal* fv;
    JVal* fscript;
    char channel[RX_CHANNEL_ID_MAX + 1];
    char token[RX_TOKEN_LEN + 1];
    char resultPath[RX_PATH_FIELD_MAX];

    *refuseReason = "malformed";

    fv = JGet(doc, "v");
    if (!fv || fv->kind != JK_NUM || fv->num != 1.0) return 0;
    if (!RxJStr(doc, "channel", channel, sizeof(channel)) ||
        strcmp(channel, RxStateChannel()) != 0)
    {
        *refuseReason = "channel-mismatch";
        return 0;
    }
    if (!RxJStr(doc, "token", token, sizeof(token)) ||
        strcmp(token, RxStateToken()) != 0)
    {
        *refuseReason = "token-mismatch";
        return 0;
    }
    /* Generation binding (#740): when the job names a receiver
       `instance`, only that generation may execute it. Jobs from an
       older driver omit the field and stay claimable. */
    {
        JVal* finst = JGet(doc, "instance");
        if (finst)
        {
            char instance[RX_REQ_ID_MAX + 1];
            if (finst->kind != JK_STR ||
                !RxJStr(doc, "instance", instance, sizeof(instance)) ||
                strcmp(instance, RxStateInstance()) != 0)
            {
                *refuseReason = "instance-mismatch";
                return 0;
            }
        }
    }
    if (!RxJStr(doc, "id", idOut, idCap) || strcmp(idOut, fileIdZ) != 0 ||
        !RxReqIdOk(idOut, strlen(idOut)))
    {
        return 0;
    }
    if (!RxJStr(doc, "method", methodOut, methodCap) || !methodOut[0] ||
        strlen(methodOut) > RX_METHOD_MAX)
    {
        return 0;
    }
    if (!RxJNum(doc, "expiresAt", expiresAt) || *expiresAt <= 0) return 0;

    fscript = JGet(doc, "script");
    if (!fscript || fscript->kind != JK_STR || fscript->slen == 0 ||
        fscript->slen > RX_SCRIPT_MAX)
    {
        *refuseReason = "script-too-large";
        return 0;
    }
    *scriptLen = fscript->slen;
    *scriptOut = (char*)malloc(fscript->slen + 1);
    if (!*scriptOut) return 0;
    memcpy(*scriptOut, fscript->str, fscript->slen);
    (*scriptOut)[fscript->slen] = '\0';

    if (!RxJStr(doc, "scriptSha256", shaOut, shaCap) || strlen(shaOut) != 64)
    {
        free(*scriptOut);
        *scriptOut = NULL;
        return 0;
    }
    if (!RxJStr(doc, "resultPath", resultPath, sizeof(resultPath)) ||
        !RxPathIsAbsolute(resultPath) || strlen(resultPath) >= resultPathCap)
    {
        free(*scriptOut);
        *scriptOut = NULL;
        return 0;
    }
    memcpy(resultPathOut, resultPath, strlen(resultPath) + 1);
    return 1;
}

/* Process one job file end-to-end. The file is always removed: claimed
   jobs leave a state record, refused/expired jobs leave their verdict. */
static int HandleJobFile(const char* idZ,
                         struct SPBasicSuite* basicP,
                         struct AEGP_UtilitySuite6* utilP,
                         long plugin_id)
{
    char path[RX_PATH_MAX];
    char inboxDir[RX_PATH_MAX];
    char buf[RX_JOB_JSON_MAX + 1];
    char id[RX_REQ_ID_MAX + 1];
    char method[RX_METHOD_MAX + 1];
    char sha[RX_TOKEN_LEN + 1];
    char resultPath[RX_PATH_FIELD_MAX];
    char* script = NULL;
    size_t scriptLen = 0;
    double expiresAt = 0;
    const char* refuse = "malformed";
    long n;
    JVal* doc = NULL;
    int rc = 0;

    {
        char name[RX_JOB_NAME_MAX + 8];
        snprintf(name, sizeof(name), "%s%s", idZ, RX_JOB_SUFFIX);
        name[sizeof(name) - 1] = '\0';
        RxJoinPath(inboxDir, sizeof(inboxDir), RxStateRoot(), "inbox");
        RxJoinPath(path, sizeof(path), inboxDir, name);
    }

    /* A state record already exists, or this plugin instance already
       ran the id: a previous dispatch claimed this job (possibly
       before a crash). Never execute twice — just drop the leftover
       file. */
    if (StateExists(idZ) || RxStateSeenBefore(idZ))
    {
        RxDeletePath(path);
        return 0;
    }

    n = RxReadFileBounded(path, buf, sizeof(buf));
    if (n <= 0)
    {
        RxDeletePath(path);
        return 0;
    }
    doc = JParseDoc(buf, (size_t)n);
    if (!doc)
    {
        WriteState(utilP, idZ, "refused", "malformed", 0, 0);
        RxDeletePath(path);
        return 0;
    }

    if (!ValidateJob(doc, idZ, id, sizeof(id), method, sizeof(method),
                     &expiresAt, &script, &scriptLen, sha, sizeof(sha),
                     resultPath, sizeof(resultPath), &refuse))
    {
        WriteState(utilP, idZ, "refused", refuse, 0, 0);
        free(script);
        JFree(doc);
        RxDeletePath(path);
        return 0;
    }
    JFree(doc);

    /* Expiry is checked at claim time only: once claimed, the script
       runs to completion (or the host dies) — that is the UNKNOWN the
       driver is built to survive. */
    if (expiresAt > 0 && expiresAt <= (double)RxNowMs())
    {
        WriteState(utilP, id, "expired", NULL, 0, 0);
        free(script);
        RxDeletePath(path);
        return 1;
    }

    /* Bind the script bytes to the digest the publisher computed. */
    {
        char actual[RX_TOKEN_LEN + 1];
        ReceiverSha256Hex((const unsigned char*)script, scriptLen, actual);
        if (!ReceiverSha256HexEqual(actual, sha))
        {
            WriteState(utilP, id, "refused", "hash-mismatch", 0, 0);
            free(script);
            RxDeletePath(path);
            return 1;
        }
    }

    /* Claim: the state record is the delivery proof. It is written
       BEFORE the job file is removed so a crash in between leaves a
       pending file that the StateExists guard above drops next tick —
       never a second execution. */
    WriteState(utilP, id, "claimed", NULL, 0, 0);
    RxDeletePath(path);
    RxStateSeenAdd(id);
    RxStateLogf(utilP, "receiver.claim id=%s method=%s", id, method);

    {
        long aerr = 0;
        char* resultText = NULL;
        char* scriptError = NULL;
        RxExecuteScript(basicP, utilP, plugin_id, script, &aerr,
                        &resultText, &scriptError);
        free(resultText);
        EnsureResult(utilP, id, resultPath, aerr, scriptError);
        WriteState(utilP, id, "done",
                   (aerr != 0 || (scriptError && scriptError[0])) ? "execute-error" : NULL,
                   aerr, 1);
        free(scriptError);
        rc = 1;
    }
    free(script);
    return rc;
}

#ifdef _WIN32
/* inbox/ entries that look like <id>.job.json. FindFirstFileW names
   come back UTF-16 and are converted to UTF-8; the id charset is
   ASCII so the suffix/id checks are unchanged. */
static int CollectJobNames(const char* inboxDir,
                           char names[RX_MAX_JOBS_SCAN][RX_JOB_NAME_MAX + 1])
{
    wchar_t* wdir = RxUtf8ToWideZ(inboxDir);
    wchar_t* pattern = NULL;
    WIN32_FIND_DATAW fd;
    HANDLE h;
    int count = 0;
    if (!wdir) return 0;
    {
        size_t n = wcslen(wdir);
        pattern = (wchar_t*)malloc((n + 3) * sizeof(wchar_t));
        if (!pattern) { free(wdir); return 0; }
        wcscpy(pattern, wdir);
        pattern[n] = L'\\';
        pattern[n + 1] = L'*';
        pattern[n + 2] = L'\0';
    }
    h = FindFirstFileW(pattern, &fd);
    free(pattern);
    free(wdir);
    if (h == INVALID_HANDLE_VALUE) return 0;
    do
    {
        char* nameZ;
        size_t nl;
        if (count >= RX_MAX_JOBS_SCAN) break;
        if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
        nameZ = RxWideToUtf8Z(fd.cFileName);
        if (!nameZ) continue;
        nl = strlen(nameZ);
        if (nl <= sizeof(RX_JOB_SUFFIX) - 1 ||
            strcmp(nameZ + nl - (sizeof(RX_JOB_SUFFIX) - 1), RX_JOB_SUFFIX) != 0)
        {
            free(nameZ);
            continue;
        }
        nl -= sizeof(RX_JOB_SUFFIX) - 1;
        if (nl == 0 || nl > RX_REQ_ID_MAX)
        {
            free(nameZ);
            continue;
        }
        {
            char idCheck[RX_REQ_ID_MAX + 1];
            if (nl >= sizeof(idCheck)) { free(nameZ); continue; }
            memcpy(idCheck, nameZ, nl);
            idCheck[nl] = '\0';
            if (!RxReqIdOk(idCheck, nl)) { free(nameZ); continue; }
        }
        if (nl + sizeof(RX_JOB_SUFFIX) >= RX_JOB_NAME_MAX + 1)
        {
            free(nameZ);
            continue;
        }
        memcpy(names[count], nameZ, nl + sizeof(RX_JOB_SUFFIX));
        names[count][nl + sizeof(RX_JOB_SUFFIX) - 1] = '\0';
        count++;
        free(nameZ);
    } while (FindNextFileW(h, &fd));
    FindClose(h);
    return count;
}
#else
static int CollectJobNames(const char* inboxDir,
                           char names[RX_MAX_JOBS_SCAN][RX_JOB_NAME_MAX + 1])
{
    DIR* d = opendir(inboxDir);
    struct dirent* de;
    int count = 0;
    if (!d) return 0;
    while ((de = readdir(d)) != NULL && count < RX_MAX_JOBS_SCAN)
    {
        size_t nl = strlen(de->d_name);
        if (nl <= sizeof(RX_JOB_SUFFIX) - 1 ||
            strcmp(de->d_name + nl - (sizeof(RX_JOB_SUFFIX) - 1), RX_JOB_SUFFIX) != 0)
            continue;
        nl -= sizeof(RX_JOB_SUFFIX) - 1;
        if (nl == 0 || nl > RX_REQ_ID_MAX) continue;
        {
            char idCheck[RX_REQ_ID_MAX + 1];
            memcpy(idCheck, de->d_name, nl);
            idCheck[nl] = '\0';
            if (!RxReqIdOk(idCheck, nl)) continue;
        }
        memcpy(names[count], de->d_name, nl + sizeof(RX_JOB_SUFFIX));
        names[count][nl + sizeof(RX_JOB_SUFFIX) - 1] = '\0';
        count++;
    }
    closedir(d);
    return count;
}
#endif

int RxJobTickOnce(struct SPBasicSuite* basicP,
                  struct AEGP_UtilitySuite6* utilP,
                  long plugin_id)
{
    char inboxDir[RX_PATH_MAX];
    char outboxDir[RX_PATH_MAX];
    char names[RX_MAX_JOBS_SCAN][RX_JOB_NAME_MAX + 1];
    int count;
    int i, j;
    int handled = 0;

    if (!RxStateRoot()[0]) return 0;
    RxJoinPath(inboxDir, sizeof(inboxDir), RxStateRoot(), "inbox");
    RxJoinPath(outboxDir, sizeof(outboxDir), RxStateRoot(), "outbox");
    if (!RxPrivatePathOk(inboxDir, 1) || !RxPrivatePathOk(outboxDir, 1))
        return 0;

    count = CollectJobNames(inboxDir, names);
    if (count == 0) return 0;

    /* Deterministic pick: lexicographically smallest pending job. */
    for (i = 1; i < count; i++)
        for (j = i; j > 0 && strcmp(names[j], names[j - 1]) < 0; j--)
        {
            char tmp[RX_JOB_NAME_MAX + 1];
            memcpy(tmp, names[j], sizeof(tmp));
            memcpy(names[j], names[j - 1], sizeof(tmp));
            memcpy(names[j - 1], tmp, sizeof(tmp));
        }

    {
        const char* first = names[0];
        size_t fl = strlen(first);
        char id[RX_REQ_ID_MAX + 1];
        memcpy(id, first, fl - (sizeof(RX_JOB_SUFFIX) - 1));
        id[fl - (sizeof(RX_JOB_SUFFIX) - 1)] = '\0';
        handled = HandleJobFile(id, basicP, utilP, plugin_id);
    }
    return handled;
}
