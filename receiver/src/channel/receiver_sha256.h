/*******************************************************************/
/*                                                                 */
/* ae-a8n A8NReceiver — SHA-256 (FIPS 180-4)                        */
/*                                                                 */
/* Self-contained libc implementation used to bind a job's script  */
/* bytes to the digest the Node side computed before publishing.   */
/*******************************************************************/

#ifndef AE_A8N_RECEIVER_SHA256_H
#define AE_A8N_RECEIVER_SHA256_H

#include <stddef.h>

/* Streaming SHA-256 context. */
typedef struct ReceiverSha256 ReceiverSha256;

ReceiverSha256* ReceiverSha256New(void);
void ReceiverSha256Free(ReceiverSha256* ctx);
void ReceiverSha256Update(ReceiverSha256* ctx, const unsigned char* data, size_t len);
/* Writes 32 bytes; ctx must not be used afterwards. */
void ReceiverSha256Final(ReceiverSha256* ctx, unsigned char out[32]);

/* One-shot helpers. outHex receives 64 lowercase hex chars + NUL. */
void ReceiverSha256Hex(const unsigned char* data, size_t len, char outHex[65]);
void ReceiverSha256FileHex(const char* pathZ, char outHex[65]);
/* Constant-time-ish hex compare of two 64-char digests. */
int ReceiverSha256HexEqual(const char* a, const char* b);

#endif /* AE_A8N_RECEIVER_SHA256_H */
