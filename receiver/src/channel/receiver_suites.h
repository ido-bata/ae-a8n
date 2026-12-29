/*******************************************************************/
/*                                                                 */
/* ae-a8n A8NReceiver — AEGP suite plumbing                         */
/*                                                                 */
/* Suite acquisition through the host's SPBasicSuite, mem-handle   */
/* reads for AEGP_ExecuteScript's result/error, and the bounded     */
/* script-execution wrapper. All AEGP calls happen on the AE main  */
/* thread inside the host-dispatched idle hook — never elsewhere.  */
/*******************************************************************/

#ifndef AE_A8N_RECEIVER_SUITES_H
#define AE_A8N_RECEIVER_SUITES_H

#include "receiver_support.h"

struct SPBasicSuite;
struct AEGP_UtilitySuite6;
struct AEGP_MemorySuite1;

/* Acquire `nameZ`/`versionL` through basicP->AcquireSuite.
   Returns the A_Err; *suitePP is set on success. */
int RxAcquireSuite(struct SPBasicSuite* basicP,
                   const struct AEGP_UtilitySuite6* utilP,
                   const char* nameZ,
                   long versionL,
                   const void** suitePP);

/* Release a suite previously acquired through RxAcquireSuite. */
void RxReleaseSuite(struct SPBasicSuite* basicP,
                    const struct AEGP_UtilitySuite6* utilP,
                    const char* nameZ,
                    long versionL);

/* Lock + copy + unlock + free an AEGP_MemHandle. Returns malloc'd
   bytes in *out (caller frees) or NULL on failure/empty. */
char* RxMemHandleBytes(struct SPBasicSuite* basicP,
                       const struct AEGP_UtilitySuite6* utilP,
                       const struct AEGP_MemorySuite1* memP,
                       void* handle,
                       size_t* outLen);

/* Execute `scriptZ` (NUL-terminated UTF-8) through
   AEGP_UtilitySuite6.AEGP_ExecuteScript. On return:
   - *aerr receives the A_Err of the call itself;
   - *scriptError receives malloc'd script-side error text or NULL;
   - *resultText receives malloc'd result text or NULL.
   Every mem handle is freed before return. */
void RxExecuteScript(struct SPBasicSuite* basicP,
                     struct AEGP_UtilitySuite6* utilP,
                     long plugin_id,
                     const char* scriptZ,
                     long* aerr,
                     char** resultText,
                     char** scriptError);

#endif /* AE_A8N_RECEIVER_SUITES_H */
