/*******************************************************************/
/*                                                                 */
/* ae-a8n A8NReceiver — job intake                                 */
/*                                                                 */
/* One job per idle dispatch: scan inbox/, validate the first      */
/* pending job against the bound channel, claim it, run its        */
/* entry script through AEGP_ExecuteScript, then publish the       */
/* per-request state and guarantee a result envelope exists.       */
/*******************************************************************/

#ifndef AE_A8N_RECEIVER_JOB_H
#define AE_A8N_RECEIVER_JOB_H

struct SPBasicSuite;
struct AEGP_UtilitySuite6;

/* Handle at most one pending job this idle dispatch. Returns 1
   when a job was claimed and executed, 0 otherwise. Must only be
   called while RxStatePollChannel reported an active channel. */
int RxJobTickOnce(struct SPBasicSuite* basicP,
                  struct AEGP_UtilitySuite6* utilP,
                  long plugin_id);

#endif /* AE_A8N_RECEIVER_JOB_H */
