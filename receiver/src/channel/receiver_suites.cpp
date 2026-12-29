#include "receiver_suites.h"

#if !defined(_WIN32)

#include <AE_GeneralPlug.h>

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "receiver_state.h"

int RxAcquireSuite(struct SPBasicSuite* basicP,
                   const struct AEGP_UtilitySuite6* utilP,
                   const char* nameZ,
                   long versionL,
                   const void** suitePP)
{
    SPErr src;
    if (!basicP || !suitePP) return A_Err_STRUCT;
    *suitePP = NULL;
    src = basicP->AcquireSuite(nameZ, (int32)versionL, suitePP);
    if (src != 0 || !*suitePP) return A_Err_STRUCT;
    (void)utilP;
    return A_Err_NONE;
}

void RxReleaseSuite(struct SPBasicSuite* basicP,
                    const struct AEGP_UtilitySuite6* utilP,
                    const char* nameZ,
                    long versionL)
{
    if (basicP && basicP->ReleaseSuite)
        basicP->ReleaseSuite(nameZ, (int32)versionL);
    (void)utilP;
}

/* Read an AEGP_MemHandle's bytes, then free the handle. Returns a
   malloc'd NUL-terminated copy or NULL. */
static char* ReadAndFreeMemHandle(
    struct SPBasicSuite* basicP,
    const struct AEGP_UtilitySuite6* utilP,
    const struct AEGP_MemorySuite1* memP,
    AEGP_MemHandle handle)
{
    void* ptr = NULL;
    AEGP_MemSize size = 0;
    char* out = NULL;
    A_Err err;

    (void)basicP;
    if (!handle || !memP) return NULL;
    err = memP->AEGP_LockMemHandle(handle, &ptr);
    if (err != A_Err_NONE) goto done;
    err = memP->AEGP_GetMemHandleSize(handle, &size);
    if (err != A_Err_NONE || !ptr || size == 0 || size > (AEGP_MemSize)8 * 1024 * 1024)
    {
        memP->AEGP_UnlockMemHandle(handle);
        goto done;
    }
    out = (char*)malloc((size_t)size + 1);
    if (out)
    {
        memcpy(out, ptr, (size_t)size);
        out[size] = '\0';
    }
    memP->AEGP_UnlockMemHandle(handle);
done:
    if (memP->AEGP_FreeMemHandle) memP->AEGP_FreeMemHandle(handle);
    (void)utilP;
    return out;
}

char* RxMemHandleBytes(struct SPBasicSuite* basicP,
                       const struct AEGP_UtilitySuite6* utilP,
                       const struct AEGP_MemorySuite1* memP,
                       void* handle,
                       size_t* outLen)
{
    char* bytes = ReadAndFreeMemHandle(basicP, utilP, memP, (AEGP_MemHandle)handle);
    if (outLen) *outLen = bytes ? strlen(bytes) : 0;
    return bytes;
}

void RxExecuteScript(struct SPBasicSuite* basicP,
                     struct AEGP_UtilitySuite6* utilP,
                     long plugin_id,
                     const char* scriptZ,
                     long* aerr,
                     char** resultText,
                     char** scriptError)
{
    const struct AEGP_MemorySuite1* memP = NULL;
    AEGP_MemHandle resultH = NULL;
    AEGP_MemHandle errorH = NULL;
    A_Err err = A_Err_STRUCT;

    if (aerr) *aerr = A_Err_STRUCT;
    if (resultText) *resultText = NULL;
    if (scriptError) *scriptError = NULL;
    if (!utilP || !utilP->AEGP_ExecuteScript || !scriptZ) return;

    /* The memory suite is needed to read the result/error handles; its
       absence degrades to "no text", never to a skipped free. */
    if (basicP)
        RxAcquireSuite(basicP, utilP, kAEGPMemorySuite,
                       kAEGPMemorySuiteVersion1, (const void**)&memP);

    err = utilP->AEGP_ExecuteScript((AEGP_PluginID)plugin_id, scriptZ,
                                    TRUE /* platform_encodingB: UTF-8 */,
                                    &resultH, &errorH);
    if (aerr) *aerr = (long)err;

    if (memP && resultH)
    {
        char* t = ReadAndFreeMemHandle(basicP, utilP, memP, resultH);
        if (resultText) *resultText = t;
    }
    else if (resultH && memP && memP->AEGP_FreeMemHandle)
    {
        memP->AEGP_FreeMemHandle(resultH);
    }
    if (memP && errorH)
    {
        char* t = ReadAndFreeMemHandle(basicP, utilP, memP, errorH);
        if (scriptError) *scriptError = t;
    }
    else if (errorH && memP && memP->AEGP_FreeMemHandle)
    {
        memP->AEGP_FreeMemHandle(errorH);
    }

    if (memP)
        RxReleaseSuite(basicP, utilP, kAEGPMemorySuite, kAEGPMemorySuiteVersion1);
}

#else /* _WIN32 */

int RxAcquireSuite(struct SPBasicSuite* basicP, const struct AEGP_UtilitySuite6* utilP,
                   const char* nameZ, long versionL, const void** suitePP)
{ (void)basicP; (void)utilP; (void)nameZ; (void)versionL; (void)suitePP; return -1; }
void RxReleaseSuite(struct SPBasicSuite* basicP, const struct AEGP_UtilitySuite6* utilP,
                    const char* nameZ, long versionL)
{ (void)basicP; (void)utilP; (void)nameZ; (void)versionL; }
char* RxMemHandleBytes(struct SPBasicSuite* basicP, const struct AEGP_UtilitySuite6* utilP,
                       const struct AEGP_MemorySuite1* memP, void* handle, size_t* outLen)
{ (void)basicP; (void)utilP; (void)memP; (void)handle; if (outLen) *outLen = 0; return NULL; }
void RxExecuteScript(struct SPBasicSuite* basicP, struct AEGP_UtilitySuite6* utilP,
                     long plugin_id, const char* scriptZ, long* aerr,
                     char** resultText, char** scriptError)
{ (void)basicP; (void)utilP; (void)plugin_id; (void)scriptZ;
  if (aerr) *aerr = -1; if (resultText) *resultText = NULL; if (scriptError) *scriptError = NULL; }

#endif
