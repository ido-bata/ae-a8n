/*******************************************************************/
/*                                                                 */
/* ae-a8n A8NReceiver — build identity                             */
/*                                                                 */
/* build.sh generates a build_identity.h on the include path      */
/* (compile-work dir first) carrying the real version, protocol   */
/* and architecture. This fallback keeps direct compilation       */
/* working with dev values; the shipped artifact is always built  */
/* through build.sh.                                               */
/*******************************************************************/

#ifndef AE_A8N_RECEIVER_BUILD_IDENTITY_H
#define AE_A8N_RECEIVER_BUILD_IDENTITY_H

#ifndef RX_PLUGIN_VERSION
#define RX_PLUGIN_VERSION "0.0.0-dev"
#endif

#ifndef RX_PROTOCOL_VERSION
#define RX_PROTOCOL_VERSION 1
#endif

#ifndef RX_BUILD_ARCH
#if defined(__arm64__) || defined(_M_ARM64)
#define RX_BUILD_ARCH "arm64"
#elif defined(__x86_64__) || defined(_M_X64)
#define RX_BUILD_ARCH "x86_64"
#else
#define RX_BUILD_ARCH "unknown"
#endif
#endif

#endif /* AE_A8N_RECEIVER_BUILD_IDENTITY_H */
