// Builds save files for the tests, with fast Argon2 settings.

import * as vault from "../server/crypto.ts";
import * as format from "../server/save_format.ts";

export const password = "HUNTER22";
export const fastKdf: vault.KdfParams = { blocks: 8, passes: 1 };

export function account(label: string, seed: number, size = 10): format.Account
{
    return { label, secret: Buffer.from(Array.from({ length: size }, (_, i) => (seed + i) & 0xFF)) };
}

export function blankSram(size = format.sramSize): Buffer
{
    return Buffer.alloc(size, 0xFF);
}

export function newInfo(salt = Buffer.alloc(16, 0x5A), overrides: Partial<format.SaveInfo> = {}): format.SaveInfo
{
    return {
        legacy: false,
        activeSlot: -1,
        saveCounter: 0,
        customOrder: false,
        reverseOrder: false,
        theme: 0,
        clock: { correctionSeconds: 0, zoneMinutes: format.defaultZoneMinutes },
        kdf: fastKdf,
        salt,
        ...overrides,
    };
}

// A save as the console's first-time setup writes it (set_pin, then saves).
export async function makeSave(accounts: format.Account[], overrides: Partial<format.SaveInfo> = {},
                               sram = blankSram()): Promise<{ sram: Buffer; info: format.SaveInfo; key: Buffer }>
{
    const info = newInfo(undefined, overrides);
    const key = (await vault.deriveKey(password, info.salt, info.kdf))!;
    const result = format.writeSave(sram, info, key, accounts);
    return { sram: result.sram, info: result.info, key };
}

export function encrypted(result: format.LoadResult): Extract<format.LoadResult, { kind: "encrypted" }>
{
    if(result.kind !== "encrypted")
    {
        throw new Error(`expected an encrypted save, got ${result.kind}`);
    }

    return result;
}
