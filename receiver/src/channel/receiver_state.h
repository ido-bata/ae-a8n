/*******************************************************************/
/*                                                                 */
/* ae-a8n A8NReceiver — channel state                              */
/*                                                                 */
/* Owns the receiver's mutable channel state: the resolved channel */
/* root, the plugin instance id, the active channel/token bound    */
/* from channel.json, the seen-request ring, and the throttled     */
/* heartbeat publish. The ONLY translation unit that owns this     */
/* state; other modules go through this API.                       */
/*******************************************************************/

#ifndef AE_A8N_RECEIVER_STATE_H
#define AE_A8N_RECEIVER_STATE_H

#include "receiver_support.h"

struct AEGP_UtilitySuite6;

/* Resolve and validate the channel root. `overrideRoot` (from
   AE_A8N_RECEIVER_CHANNEL) wins; otherwise $HOME/.ae-a8n/receiver.
   Returns 1 when the root is usable, 0 when the receiver stays
   disabled. Never creates directories — the Node side owns layout. */
int RxStateConfigure(const char* overrideRoot);

/* "" when disabled. */
const char* RxStateRoot(void);
const char* RxStateInstance(void);

/* Per-idle-tick channel poll. Re-reads channel.json, enforces the
   privacy contract AND the target binding (#746: channel.json must
   name this process by pid + start time), binds channel+token for
   this tick, and publishes the heartbeat (throttled). Returns 1
   while a live channel is bound; 0 when absent, revoked, mismatched,
   unbound, or unreadable — the receiver then claims nothing. */
int RxStatePollChannel(struct AEGP_UtilitySuite6* utilP,
                       long plugin_id,
                       const char* aeVersionZ);

/* Bound for the current tick; valid only while PollChannel returned 1. */
const char* RxStateChannel(void);
const char* RxStateToken(void);

/* Seen-request ring: a job id is executed at most once per plugin
   lifetime even if its file reappears. */
int RxStateSeenBefore(const char* idZ);
void RxStateSeenAdd(const char* idZ);

/* Debug log sink (AEGP_WriteToDebugLog), throttled by caller policy. */
void RxStateLog(struct AEGP_UtilitySuite6* utilP, const char* msgZ);
void RxStateLogf(struct AEGP_UtilitySuite6* utilP, const char* fmtZ, ...);

#endif /* AE_A8N_RECEIVER_STATE_H */
