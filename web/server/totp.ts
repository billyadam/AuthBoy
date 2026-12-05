// TOTP and Base32, as in src/totp.cpp (RFC 6238 / RFC 4226, HMAC-SHA-1) and the console's
// secret key checks (src/account_editor.cpp).

import { createHmac } from "node:crypto";

export const period = 30;
export const digits = 6;

export const maxSecretChars = 64;
export const maxSecretBytes = 40;

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

// RFC 4648 Base32, case-insensitive; spaces, dashes and '=' ignored. null on a bad character
// or if the result is longer than capacity.
export function base32Decode(text: string, capacity: number = maxSecretBytes): Buffer | null
{
    const out: number[] = [];
    let buffer = 0;
    let bits = 0;

    for(const c of text.toUpperCase())
    {
        if(c === " " || c === "-" || c === "=")
        {
            continue;
        }

        const value = alphabet.indexOf(c);

        if(value < 0)
        {
            return null;
        }

        buffer = ((buffer << 5) | value) & 0xFFFF;
        bits += 5;

        if(bits >= 8)
        {
            if(out.length >= capacity)
            {
                return null;
            }

            bits -= 8;
            out.push((buffer >> bits) & 0xFF);
        }
    }

    return Buffer.from(out);
}

export function base32Encode(data: Buffer): string
{
    let out = "";
    let buffer = 0;
    let bits = 0;

    for(const byte of data)
    {
        buffer = ((buffer << 8) | byte) & 0xFFFF;
        bits += 8;

        while(bits >= 5)
        {
            bits -= 5;
            out += alphabet[(buffer >> bits) & 31];
        }
    }

    if(bits > 0)
    {
        out += alphabet[(buffer << (5 - bits)) & 31];
    }

    return out;
}

export function hotp(key: Buffer, counter: bigint, codeDigits: number = digits): number
{
    const message = Buffer.alloc(8);
    message.writeBigUInt64BE(counter);
    const mac = createHmac("sha1", key).update(message).digest();
    const offset = mac[mac.length - 1] & 0x0F;
    const binary = mac.readUInt32BE(offset) & 0x7FFFFFFF;
    return binary % 10 ** codeDigits;
}

export function totp(key: Buffer, unixSeconds: number, codeDigits: number = digits, codePeriod: number = period): number
{
    const time = Math.max(0, Math.floor(unixSeconds));
    return hotp(key, BigInt(Math.floor(time / codePeriod)), codeDigits);
}

// The console's checks for a typed secret key. Returns the decoded key, or the message the
// console would show. Spaces and dashes (common when pasting) are removed first.
export function parseSecret(text: string): { secret: Buffer } | { error: string }
{
    const cleaned = text.replace(/[\s-]/g, "").replace(/=+$/, "").toUpperCase();

    if(cleaned.length > maxSecretChars)
    {
        return { error: "Too long: at most 64 characters" };
    }

    if(! /^[A-Z2-7]*$/.test(cleaned))
    {
        return { error: "Invalid key: only A-Z and 2-7" };
    }

    const remainder = cleaned.length % 8;

    if(cleaned.length < 16)
    {
        return { error: "Too short: keys are usually 16+ chars" };
    }

    if(remainder === 1 || remainder === 3 || remainder === 6)
    {
        return { error: "Wrong length: a char is missing?" };
    }

    const secret = base32Decode(cleaned);

    if(! secret || secret.length === 0)
    {
        return { error: "Invalid key" };
    }

    return { secret };
}
