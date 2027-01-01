/*******************************************************************/
/*                                                                 */
/* ae-a8n A8NReceiver — product-bundled in-AE receiver (Issue #728) */
/*                                                                 */
/* AEGP plug-in that executes ae-a8n entry scripts inside After    */
/* Effects on the host-dispatched idle hook, over a private file   */
/* channel the Node driver publishes into.                          */
/*                                                                 */
/* LIFECYCLE:                                                     */
/*   A8NReceiverEntry (PiPL entry point) performs ONLY             */
/*   registration-safe work: stores the SPBasicSuite, registers    */
/*   the plug-in identity and the idle hook, resolves the channel  */
/*   root (AE_A8N_RECEIVER_CHANNEL or ~/.ae-a8n/receiver). It       */
/*   never touches project state at load.                           */
/*                                                                 */
/*   ReceiverIdleHook is dispatched by the host on the AE main     */
/*   thread — the only context in which AEGP calls (including      */
/*   AEGP_ExecuteScript) are legal. Each dispatch polls            */
/*   channel.json, publishes the heartbeat, and handles at most    */
/*   one pending job.                                              */
/*                                                                 */
/* CHANNEL CONTRACT: see specs/in-ae-receiver.md. Jobs carry the  */
/* channel id + token, an expiry, and the SHA-256 of the entry     */
/* script; the receiver claims by writing a per-request state     */
/* record, runs the script through AEGP_ExecuteScript, and        */
/* guarantees a result envelope exists at the job's resultPath.   */
/*******************************************************************/

#include <AE_GeneralPlug.h>

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "intake/receiver_job.h"
#include "channel/receiver_state.h"
#include "channel/receiver_suites.h"
#include "channel/receiver_support.h"

#define RECEIVER_PLUGIN_NAME "ae-a8n A8NReceiver"

/* Entry-point export: dllexport on Windows, default visibility on
   ELF/Mach-O. extern "C" keeps the symbol unmangled on both. */
#if defined(_WIN32)
#define RX_PLUGIN_EXPORT __declspec(dllexport)
#else
#define RX_PLUGIN_EXPORT __attribute__((visibility("default")))
#endif

/* Host state kept between the entry point and idle-hook dispatch.
   AEGPs are not unloaded by AE, so static lifetime is safe (same
   convention as the SDK samples). */
static struct SPBasicSuite* s_basicP = NULL;
static AEGP_PluginID s_hook_plugin_id = 0;
static AEGP_PluginID s_aegp_plugin_id = 0;

static A_Err ReceiverIdleHook(
    AEGP_GlobalRefcon plugin_refconP, /* >> unused */
    AEGP_IdleRefcon refconP,          /* >> unused */
    A_long* max_sleepPL)              /* <> throttle hint (1/60 s units) */
{
    const struct AEGP_UtilitySuite6* utilP = NULL;
    char version[48];
    A_Boolean scripting = FALSE;
    int active;

    (void)plugin_refconP;
    (void)refconP;

    /* Ask for a dispatch roughly every 100 ms; the host may dispatch
       more often when busy. The hint can never change semantics. */
    if (max_sleepPL) *max_sleepPL = 6;

    if (!s_basicP) return A_Err_STRUCT;
    version[0] = '\0';

    if (RxAcquireSuite(s_basicP, NULL, kAEGPUtilitySuite,
                       kAEGPUtilitySuiteVersion6, (const void**)&utilP) != A_Err_NONE)
    {
        return A_Err_STRUCT;
    }

    /* AE version for the heartbeat, best-effort. */
    if (utilP->AEGP_GetDriverImplementationVersion)
    {
        A_short maj = 0, min = 0;
        if (utilP->AEGP_GetDriverImplementationVersion(&maj, &min) == A_Err_NONE)
            snprintf(version, sizeof(version), "%d.%d", (int)maj, (int)min);
        version[sizeof(version) - 1] = '\0';
    }

    active = RxStatePollChannel((struct AEGP_UtilitySuite6*)utilP,
                                (long)s_aegp_plugin_id, version);
    if (active)
    {
        /* Scripting availability is checked once per active tick set;
           a disabled scripting engine cannot run entry scripts, so
           jobs would only ever expire. Report through the heartbeat
           by simply not claiming: the state poll above already ran. */
        if (utilP->AEGP_IsScriptingAvailable)
        {
            utilP->AEGP_IsScriptingAvailable(&scripting);
            if (!scripting)
            {
                active = 0;
            }
        }
        if (active)
        {
            RxJobTickOnce(s_basicP, (struct AEGP_UtilitySuite6*)utilP,
                          (long)s_aegp_plugin_id);
        }
    }

    RxReleaseSuite(s_basicP, (struct AEGP_UtilitySuite6*)utilP,
                   kAEGPUtilitySuite, kAEGPUtilitySuiteVersion6);
    return A_Err_NONE;
}

/* Entry point exported through the PiPL resource's CodeMac* entries.
   Signature: AEGP_PluginInitFuncPrototype (AE_GeneralPlug.h).
   extern "C" is required: the PiPL entry-point name resolves against
   the unmangled symbol table. */
extern "C" RX_PLUGIN_EXPORT A_Err A8NReceiverEntry(
    struct SPBasicSuite* pica_basicP, /* >> host callback suite table */
    A_long driver_major_versionL,     /* >> AE plug-in API major */
    A_long driver_minor_versionL,     /* >> AE plug-in API minor */
    AEGP_PluginID aegp_plugin_id,     /* >> host-assigned plugin id */
    AEGP_GlobalRefcon* global_refconP) /* << unused: no hooks need it */
{
    const struct AEGP_UtilitySuite6* utilP = NULL;
    const struct AEGP_RegisterSuite5* regP = NULL;
    A_Err first_err = A_Err_NONE;
    char* channelEnv;

    (void)driver_major_versionL;
    (void)driver_minor_versionL;
    (void)global_refconP;

    if (!pica_basicP) return A_Err_STRUCT;

    s_basicP = pica_basicP;
    s_hook_plugin_id = aegp_plugin_id;
    s_aegp_plugin_id = aegp_plugin_id;

    /* Channel root: explicit override for development, otherwise the
       per-user default the Node driver prepares. Resolving a root is
       NOT activation (#746): the receiver claims and heartbeats only
       while channel.json names THIS process as its target — an
       unbound or foreign-bound channel leaves it completely inert. */
    channelEnv = RxEnvVar("AE_A8N_RECEIVER_CHANNEL");
    (void)RxStateConfigure(channelEnv);
    free(channelEnv);

    /* Registration-safe work ONLY. Suite-acquisition failure aborts
       plug-in init (fail closed). */
    if (RxAcquireSuite(pica_basicP, NULL, kAEGPUtilitySuite,
                       kAEGPUtilitySuiteVersion6, (const void**)&utilP) != A_Err_NONE)
    {
        return A_Err_STRUCT;
    }
    if (RxAcquireSuite(pica_basicP, (struct AEGP_UtilitySuite6*)utilP,
                       kAEGPRegisterSuite, kAEGPRegisterSuiteVersion5,
                       (const void**)&regP) != A_Err_NONE)
    {
        RxReleaseSuite(pica_basicP, (struct AEGP_UtilitySuite6*)utilP,
                       kAEGPUtilitySuite, kAEGPUtilitySuiteVersion6);
        return A_Err_STRUCT;
    }

    /* Register the plug-in identity for AEGP calls that require one;
       fall back to the entry-point id if registration fails. */
    if (utilP->AEGP_RegisterWithAEGP)
    {
        AEGP_PluginID registered_id = 0;
        if (utilP->AEGP_RegisterWithAEGP(NULL, RECEIVER_PLUGIN_NAME,
                                       &registered_id) == A_Err_NONE &&
            registered_id != 0)
        {
            s_aegp_plugin_id = registered_id;
        }
    }

    /* The idle hook is the whole execution context: without it the
       receiver can never run a job, so registration failure fails
       closed. */
    if (regP->AEGP_RegisterIdleHook)
    {
        if (regP->AEGP_RegisterIdleHook(s_hook_plugin_id, ReceiverIdleHook, NULL)
            != A_Err_NONE)
        {
            first_err = A_Err_STRUCT;
        }
    }
    else
    {
        first_err = A_Err_STRUCT;
    }

    RxReleaseSuite(pica_basicP, (struct AEGP_UtilitySuite6*)utilP,
                   kAEGPRegisterSuite, kAEGPRegisterSuiteVersion5);
    RxReleaseSuite(pica_basicP, (struct AEGP_UtilitySuite6*)utilP,
                   kAEGPUtilitySuite, kAEGPUtilitySuiteVersion6);

    return first_err;
}
