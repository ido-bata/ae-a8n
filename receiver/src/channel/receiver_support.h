/*******************************************************************/
/*                                                                 */
/* ae-a8n A8NReceiver — shared pure helpers                         */
/*                                                                 */
/* Bounded file IO, path joins, id/token shape checks, instance    */
/* id generation, JSON string escaping, the bounded JSON emit      */
/* cursor. No channel state, no AEGP calls — safe to use from      */
/* every receiver module. POSIX only (macOS is the first target).  */
/*******************************************************************/

#ifndef AE_A8N_RECEIVER_SUPPORT_H
#define AE_A8N_RECEIVER_SUPPORT_H

#include <stddef.h>

#include "receiver_json.h"

/* Channel implementation bound. */
#define RX_PATH_MAX 4096
#define RX_REQ_ID_MAX 128
#define RX_CHANNEL_ID_MAX 64
#define RX_TOKEN_LEN 64
/* Largest job document the receiver will read (script + envelope). */
#define RX_JOB_JSON_MAX (1024 * 1024)
/* Largest script payload accepted for AEGP_ExecuteScript. */
#define RX_SCRIPT_MAX (768 * 1024)

/* Bounded JSON emit cursor — overflow is flagged, never silently
   truncated mid-token. */
typedef struct
{
    char* cur;
    size_t left;
    int of;
} RxJBuf;

void RxJoinPath(char* out, size_t cap, const char* a, const char* b);
/* Read a whole regular file, bounded. O_NOFOLLOW refuses symlinks at
   open time; fstat confirms a regular file and caps the read so a
   swapped or grown file is refused rather than truncated. Returns
   length or -1. */
long RxReadFileBounded(const char* pathZ, char* buf, size_t cap);
/* Publish `textZ` at `finalPathZ` atomically or fail explicitly:
   staging file O_NOFOLLOW + owner-only, full write + fsync, then
   rename(2). No non-atomic fallback — a failure returns -1 and the
   caller's outcome is UNKNOWN. */
int RxWriteFileAtomic(const char* finalPathZ, const char* textZ, size_t len);
/* lstat + privacy check: must exist, not be a symlink, and not
   group/other accessible. kind: 0=file 1=dir. */
int RxPrivatePathOk(const char* pathZ, int wantDir);
long long RxFileMtimeMs(const char* pathZ);
int RxFileExists(const char* pathZ);
long long RxNowMs(void);

/* requestId shape: the Node side issues UUIDs; the charset bound is
   deliberately wider so a future id scheme does not need a plugin
   change. */
int RxReqIdOk(const char* idZ, size_t len);
/* channel id: printable, bounded, no separators. */
int RxChannelIdOk(const char* idZ, size_t len);
/* token: 64 lowercase hex chars. */
int RxTokenOk(const char* tokZ, size_t len);
/* instance id: "r" + hex timestamp + hex random, bounded. */
void RxMakeInstance(char* out, size_t cap);

void RxJsonEscape(char* out, size_t cap, const char* inZ);
void RxJBInit(RxJBuf* b, char* buf, size_t cap);
void RxJBPut(RxJBuf* b, const char* s);
void RxJBPutc(RxJBuf* b, char c);
void RxJBNum(RxJBuf* b, long v);
void RxJBEsc(RxJBuf* b, const char* s);

/* JVal string accessor that NUL-terminates into `dst` (cap bytes).
   Returns 1 on success; 0 when absent, not a string, or too large. */
int RxJStr(JVal* v, const char* key, char* dst, size_t cap);
/* JVal number accessor; returns 1 when the field is a finite number. */
int RxJNum(JVal* v, const char* key, double* out);

#endif /* AE_A8N_RECEIVER_SUPPORT_H */
