// The console's encryption (src/vault.cpp, Monocypher), rebuilt on Node's built-in crypto:
//   key:        Argon2id, 1 lane, 32-byte tag, password normalized to upper case
//   encryption: XChaCha20-Poly1305 (draft-irtf-cfrg-xchacha), as Monocypher's crypto_aead_lock
// Checked against the same official vectors as tests/vault_host_test.cpp (see web/test).

import { argon2, createCipheriv, createDecipheriv, timingSafeEqual } from "node:crypto";

export const keySize = 32;
export const saltSize = 16;
export const nonceSize = 24;
export const macSize = 16;

export const minPasswordChars = 6;
export const maxPasswordChars = 16;

export interface KdfParams
{
    blocks: number;     // memory in KiB
    passes: number;
}

// Limits accepted from a save file (vault.h).
export function kdfParamsValid(params: KdfParams): boolean
{
    return params.blocks >= 8 && params.blocks <= 192 && params.passes >= 1 && params.passes <= 64;
}

// Upper case A-Z / 0-9, 6-16 characters (vault::normalize_pin). null if not a valid password.
export function normalizePassword(password: string): Buffer | null
{
    if(password.length < minPasswordChars || password.length > maxPasswordChars)
    {
        return null;
    }

    const upper = password.toUpperCase();

    if(! /^[A-Z0-9]+$/.test(upper))
    {
        return null;
    }

    return Buffer.from(upper, "ascii");
}

export interface Argon2Extras
{
    secret?: Buffer;
    associatedData?: Buffer;
    parallelism?: number;
}

export function argon2id(message: Buffer, salt: Buffer, params: KdfParams, tagLength: number,
                         extras: Argon2Extras = {}): Promise<Buffer>
{
    return new Promise((resolve, reject) =>
    {
        argon2("argon2id", {
            message,
            nonce: salt,
            parallelism: extras.parallelism ?? 1,
            tagLength,
            memory: params.blocks,
            passes: params.passes,
            ...(extras.secret ? { secret: extras.secret } : {}),
            ...(extras.associatedData ? { associatedData: extras.associatedData } : {}),
        }, (error, result) => error ? reject(error) : resolve(Buffer.from(result)));
    });
}

// vault::derive_key. null if the password or the params are invalid.
export async function deriveKey(password: string, salt: Buffer, params: KdfParams): Promise<Buffer | null>
{
    const normalized = normalizePassword(password);

    if(! normalized || ! kdfParamsValid(params) || salt.length !== saltSize)
    {
        return null;
    }

    try
    {
        return await argon2id(normalized, salt, params, keySize);
    }
    finally
    {
        normalized.fill(0);
    }
}

function rotl(value: number, bits: number): number
{
    return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

// HChaCha20: derives XChaCha20's subkey from the key and the first 16 bytes of the nonce.
export function hchacha20(key: Buffer, nonce16: Buffer): Buffer
{
    const s = new Uint32Array(16);
    s[0] = 0x61707865;
    s[1] = 0x3320646e;
    s[2] = 0x79622d32;
    s[3] = 0x6b206574;

    for(let i = 0; i < 8; ++i)
    {
        s[4 + i] = key.readUInt32LE(i * 4);
    }

    for(let i = 0; i < 4; ++i)
    {
        s[12 + i] = nonce16.readUInt32LE(i * 4);
    }

    const quarter = (a: number, b: number, c: number, d: number) =>
    {
        s[a] = s[a] + s[b]; s[d] = rotl(s[d] ^ s[a], 16);
        s[c] = s[c] + s[d]; s[b] = rotl(s[b] ^ s[c], 12);
        s[a] = s[a] + s[b]; s[d] = rotl(s[d] ^ s[a], 8);
        s[c] = s[c] + s[d]; s[b] = rotl(s[b] ^ s[c], 7);
    };

    for(let round = 0; round < 10; ++round)
    {
        quarter(0, 4, 8, 12);
        quarter(1, 5, 9, 13);
        quarter(2, 6, 10, 14);
        quarter(3, 7, 11, 15);
        quarter(0, 5, 10, 15);
        quarter(1, 6, 11, 12);
        quarter(2, 7, 8, 13);
        quarter(3, 4, 9, 14);
    }

    const out = Buffer.alloc(32);

    for(let i = 0; i < 4; ++i)
    {
        out.writeUInt32LE(s[i], i * 4);
        out.writeUInt32LE(s[12 + i], 16 + i * 4);
    }

    s.fill(0);
    return out;
}

function ietfParts(key: Buffer, nonce: Buffer): { subkey: Buffer; nonce12: Buffer }
{
    if(key.length !== keySize || nonce.length !== nonceSize)
    {
        throw new Error("bad key or nonce size");
    }

    const nonce12 = Buffer.alloc(12);
    nonce.copy(nonce12, 4, 16, 24);
    return { subkey: hchacha20(key, nonce.subarray(0, 16)), nonce12 };
}

// vault::seal: returns the ciphertext and the tag.
export function seal(key: Buffer, nonce: Buffer, ad: Buffer, plaintext: Buffer): { ciphertext: Buffer; mac: Buffer }
{
    const { subkey, nonce12 } = ietfParts(key, nonce);

    try
    {
        const cipher = createCipheriv("chacha20-poly1305", subkey, nonce12, { authTagLength: macSize });
        cipher.setAAD(ad, { plaintextLength: plaintext.length });
        const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        return { ciphertext, mac: cipher.getAuthTag() };
    }
    finally
    {
        subkey.fill(0);
    }
}

// vault::open: the plaintext, or null if the key is wrong or anything was modified.
export function open(key: Buffer, nonce: Buffer, ad: Buffer, ciphertext: Buffer, mac: Buffer): Buffer | null
{
    const { subkey, nonce12 } = ietfParts(key, nonce);

    try
    {
        const decipher = createDecipheriv("chacha20-poly1305", subkey, nonce12, { authTagLength: macSize });
        decipher.setAAD(ad, { plaintextLength: ciphertext.length });
        decipher.setAuthTag(mac);
        const plaintext = decipher.update(ciphertext);

        try
        {
            decipher.final();
        }
        catch
        {
            plaintext.fill(0);
            return null;
        }

        return plaintext;
    }
    finally
    {
        subkey.fill(0);
    }
}

export function keysEqual(a: Buffer, b: Buffer): boolean
{
    return a.length === b.length && timingSafeEqual(a, b);
}
