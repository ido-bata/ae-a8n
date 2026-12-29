/*******************************************************************/
/*                                                                 */
/* ae-a8n A8NReceiver — SHA-256 (FIPS 180-4)                        */
/*                                                                 */
/* Standard construction; self-contained, libc only.               */
/*******************************************************************/

#include "receiver_sha256.h"

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

struct ReceiverSha256
{
    uint32_t h[8];
    uint64_t len;
    unsigned char buf[64];
    size_t buflen;
};

static const uint32_t S256_K[64] = {
    0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u,
    0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
    0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u,
    0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
    0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu,
    0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
    0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u,
    0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
    0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u,
    0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
    0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u,
    0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
    0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u,
    0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
    0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u,
    0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u
};

static uint32_t Ror32(uint32_t x, int n) { return (x >> n) | (x << (32 - n)); }

static void Sha256Block(ReceiverSha256* s, const unsigned char* p)
{
    uint32_t w[64];
    int i;
    for (i = 0; i < 16; i++)
        w[i] = ((uint32_t)p[i * 4] << 24) | ((uint32_t)p[i * 4 + 1] << 16) |
               ((uint32_t)p[i * 4 + 2] << 8) | (uint32_t)p[i * 4 + 3];
    for (i = 16; i < 64; i++)
    {
        uint32_t s0 = Ror32(w[i - 15], 7) ^ Ror32(w[i - 15], 18) ^ (w[i - 15] >> 3);
        uint32_t s1 = Ror32(w[i - 2], 17) ^ Ror32(w[i - 2], 19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    {
        uint32_t a = s->h[0], b = s->h[1], c = s->h[2], d = s->h[3];
        uint32_t e = s->h[4], f = s->h[5], g = s->h[6], h = s->h[7];
        for (i = 0; i < 64; i++)
        {
            uint32_t S1 = Ror32(e, 6) ^ Ror32(e, 11) ^ Ror32(e, 25);
            uint32_t ch = (e & f) ^ (~e & g);
            uint32_t t1 = h + S1 + ch + S256_K[i] + w[i];
            uint32_t S0 = Ror32(a, 2) ^ Ror32(a, 13) ^ Ror32(a, 22);
            uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
            uint32_t t2 = S0 + maj;
            h = g; g = f; f = e; e = d + t1;
            d = c; c = b; b = a; a = t1 + t2;
        }
        s->h[0] += a; s->h[1] += b; s->h[2] += c; s->h[3] += d;
        s->h[4] += e; s->h[5] += f; s->h[6] += g; s->h[7] += h;
    }
}

static void Sha256Init(ReceiverSha256* s)
{
    static const uint32_t H0[8] = {
        0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
        0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u
    };
    memcpy(s->h, H0, sizeof(H0));
    s->len = 0;
    s->buflen = 0;
}

static void Sha256Update(ReceiverSha256* s, const unsigned char* p, size_t n)
{
    s->len += n;
    while (n > 0)
    {
        size_t take = 64 - s->buflen;
        if (take > n) take = n;
        memcpy(s->buf + s->buflen, p, take);
        s->buflen += take;
        p += take;
        n -= take;
        if (s->buflen == 64)
        {
            Sha256Block(s, s->buf);
            s->buflen = 0;
        }
    }
}

static void Sha256Final(ReceiverSha256* s, unsigned char out[32])
{
    uint64_t bits = s->len * 8;
    unsigned char pad = 0x80;
    unsigned char zero = 0;
    unsigned char lenbuf[8];
    int i;
    for (i = 0; i < 8; i++) lenbuf[i] = (unsigned char)(bits >> (56 - i * 8));
    Sha256Update(s, &pad, 1);
    while (s->buflen != 56) Sha256Update(s, &zero, 1);
    Sha256Update(s, lenbuf, 8);
    for (i = 0; i < 8; i++)
    {
        out[i * 4] = (unsigned char)(s->h[i] >> 24);
        out[i * 4 + 1] = (unsigned char)(s->h[i] >> 16);
        out[i * 4 + 2] = (unsigned char)(s->h[i] >> 8);
        out[i * 4 + 3] = (unsigned char)(s->h[i]);
    }
}

ReceiverSha256* ReceiverSha256New(void)
{
    ReceiverSha256* s = (ReceiverSha256*)malloc(sizeof(ReceiverSha256));
    if (s)
    {
        Sha256Init(s);
    }
    return s;
}

void ReceiverSha256Free(ReceiverSha256* ctx)
{
    free(ctx);
}

void ReceiverSha256Update(ReceiverSha256* ctx, const unsigned char* data, size_t len)
{
    if (ctx && data && len)
    {
        Sha256Update(ctx, data, len);
    }
}

void ReceiverSha256Final(ReceiverSha256* ctx, unsigned char out[32])
{
    if (!ctx)
    {
        memset(out, 0, 32);
        return;
    }
    Sha256Final(ctx, out);
}

static void HexEncode(const unsigned char* digest, char outHex[65])
{
    static const char* DIGITS = "0123456789abcdef";
    int i;
    for (i = 0; i < 32; i++)
    {
        outHex[i * 2] = DIGITS[digest[i] >> 4];
        outHex[i * 2 + 1] = DIGITS[digest[i] & 0x0f];
    }
    outHex[64] = '\0';
}

void ReceiverSha256Hex(const unsigned char* data, size_t len, char outHex[65])
{
    ReceiverSha256* s = ReceiverSha256New();
    unsigned char digest[32];
    if (!s)
    {
        memset(outHex, '0', 64);
        outHex[64] = '\0';
        return;
    }
    Sha256Update(s, data, len);
    Sha256Final(s, digest);
    free(s);
    HexEncode(digest, outHex);
}

void ReceiverSha256FileHex(const char* pathZ, char outHex[65])
{
    FILE* f = fopen(pathZ, "rb");
    ReceiverSha256* s;
    unsigned char digest[32];
    unsigned char buf[8192];
    size_t n;
    if (!f)
    {
        memset(outHex, '0', 64);
        outHex[64] = '\0';
        return;
    }
    s = ReceiverSha256New();
    if (!s)
    {
        fclose(f);
        memset(outHex, '0', 64);
        outHex[64] = '\0';
        return;
    }
    while ((n = fread(buf, 1, sizeof(buf), f)) > 0)
    {
        Sha256Update(s, buf, n);
    }
    fclose(f);
    Sha256Final(s, digest);
    free(s);
    HexEncode(digest, outHex);
}

int ReceiverSha256HexEqual(const char* a, const char* b)
{
    size_t i;
    unsigned char diff = 0;
    if (!a || !b)
    {
        return 0;
    }
    for (i = 0; i < 64; i++)
    {
        diff |= (unsigned char)(a[i] ^ b[i]);
    }
    diff |= (unsigned char)(a[64] ^ b[64]);
    return diff == 0;
}
