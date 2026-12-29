/*******************************************************************/
/*                                                                 */
/* ae-a8n A8NReceiver — PiPL resource                               */
/*                                                                 */
/* Declares Kind 'AEGP' (general plug-in), display name and the    */
/* Mach-O entry-point symbol exported by src/receiver.cpp.         */
/*******************************************************************/

#include "AEConfig.h"

#ifndef AE_OS_WIN
	#include "AE_General.r"
#endif

resource 'PiPL' (16000) {
	{
		/* array properties: 7 elements */
		/* [1] */
		Kind {
			AEGP
		},
		/* [2] */
		Name {
			"A8NReceiver"
		},
		/* [3] */
		Category {
			"General Plugin"
		},
		/* [4] */
		Version {
			65536
		},
		/* [5] */
#ifdef AE_OS_WIN
		CodeWin64X86 {"A8NReceiverEntry"},
#elif defined(AE_OS_MAC)
		CodeMacIntel64 {"A8NReceiverEntry"},
		CodeMacARM64 {"A8NReceiverEntry"},
#endif
	}
};
