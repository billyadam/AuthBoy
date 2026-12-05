// The console's save format (src/account_store.cpp), read and written byte for byte.
//
// SRAM is 32 KB: two 16 KB slots, each holding a version 4 save block, then a clock record.
// Saves alternate between the slots; the valid one with the newer save_counter is current.
// Encrypted version 3 saves (16 accounts, at offset 0) are read and upgraded on the next save.
// Unencrypted saves (version 2, or 3 / 4 without the encrypted flag) are rejected and never written.
//
// Layout (GBA and this file: little-endian, 4-byte alignment, no padding inside these structs):
//   save_header   68 bytes   magic[8] version flags save_counter kdf_blocks kdf_passes salt[16] nonce[24]
//   account       58 bytes   label[17] secret_size secret[40]
//   save_block    14944      header, mac[16] @68, checksum @84, slot_checksum @88, payload @92
//   payload       14852      count (int32), account[256]
//   clock_record  20 bytes   @14944 in the slot: magic "CLK1", save_counter, correction (int32),
//                            zone_minutes (int16), reserved (uint16), checksum (FNV-1a of the first 16)

import { randomBytes } from "node:crypto";

import * as vault from "./crypto.ts";

export const sramSize = 32 * 1024;
export const slotSize = 16 * 1024;
export const slotCount = 2;

export const maxAccounts = 256;
export const maxLabelChars = 16;
export const maxSecretBytes = 40;

const saveMagic = Buffer.from("GBATOTP\0", "latin1");
const saveVersion = 4;
const flagEncrypted = 1;
const flagCustomOrder = 2;
const flagReverseOrder = 4;
const themeShift = 8;
const themeMask = 0xFF << themeShift;
export const themeCount = 5;

export const themeNames = ["Field Guide", "Classic Original", "Net Link", "Pocket LCD", "Phosphor"];

// Argon2id cost for new passwords (account_store.cpp default_kdf_params).
export const defaultKdfParams: vault.KdfParams = { blocks: 128, passes: 4 };

export const headerSize = 68;
const headerOffsets = { magic: 0, version: 8, flags: 12, counter: 16, kdfBlocks: 20, kdfPasses: 24, salt: 28, nonce: 44 };

export const accountSize = 58;
const accountOffsets = { label: 0, secretSize: 17, secret: 18 };

const block = { mac: 68, checksum: 84, slotChecksum: 88, payload: 92 };
export const payloadSize = 4 + maxAccounts * accountSize;       // 14852
export const blockSize = block.payload + payloadSize;           // 14944

const legacyMaxAccounts = 16;
const legacyPayloadOffset = 88;
const legacyPayloadSize = 4 + legacyMaxAccounts * accountSize;  // 932
export const legacyBlockSize = legacyPayloadOffset + legacyPayloadSize;     // 1020

const clockMagic = Buffer.from("CLK1", "latin1");
export const clockRecordOffset = Math.ceil(blockSize / 4) * 4;  // 14944
const clockRecordSize = 20;

export const defaultZoneMinutes = 7 * 60;

export interface ClockSettings
{
    correctionSeconds: number;
    zoneMinutes: number;
}

export interface Account
{
    label: string;
    secret: Buffer;
}

export type SortMode = "az" | "za" | "custom";

// Everything in the save besides the accounts. Kept as loaded and written back unchanged.
export interface SaveInfo
{
    legacy: boolean;            // a version 3 save
    activeSlot: number;
    saveCounter: number;
    customOrder: boolean;
    reverseOrder: boolean;
    theme: number;              // 0..themeCount-1 (unknown values read as 0, as on the console)
    clock: ClockSettings;
    kdf: vault.KdfParams;
    salt: Buffer;
}

export type LoadResult =
    | { kind: "rejected" }      // contains an unencrypted save: never touched
    | { kind: "empty" }         // no usable save (blank, damaged, or unusable password settings)
    | { kind: "encrypted"; info: SaveInfo; header: Buffer; mac: Buffer; ciphertext: Buffer };

function fnv1a(hash: number, data: Uint8Array): number
{
    for(const byte of data)
    {
        hash ^= byte;
        hash = Math.imul(hash, 16777619) >>> 0;
    }

    return hash >>> 0;
}

export function checksum(data: Uint8Array): number
{
    return fnv1a(2166136261, data);
}

// Everything in the block except the slot_checksum field.
function slotChecksum(blockBytes: Buffer): number
{
    const hash = checksum(blockBytes.subarray(0, block.slotChecksum));
    return fnv1a(hash, blockBytes.subarray(block.payload, blockSize));
}

function magicMatches(header: Buffer): boolean
{
    return header.subarray(0, 8).equals(saveMagic);
}

export function clockSettingsValid(settings: ClockSettings): boolean
{
    const zone = settings.zoneMinutes;
    return zone >= -12 * 60 && zone <= 14 * 60 && zone % 15 === 0;
}

function containsUnencryptedSave(sram: Buffer): boolean
{
    for(let slot = 0; slot < slotCount; ++slot)
    {
        const header = sram.subarray(slot * slotSize, slot * slotSize + headerSize);
        const version = header.readInt32LE(headerOffsets.version);
        const flags = header.readUInt32LE(headerOffsets.flags);

        if(magicMatches(header) &&
           (version === 2 || ((version === 3 || version === saveVersion) && ! (flags & flagEncrypted))))
        {
            return true;
        }
    }

    return false;
}

function slotValid(blockBytes: Buffer): boolean
{
    const version = blockBytes.readInt32LE(headerOffsets.version);
    const flags = blockBytes.readUInt32LE(headerOffsets.flags);

    if(! magicMatches(blockBytes) || version !== saveVersion || ! (flags & flagEncrypted))
    {
        return false;
    }

    return blockBytes.readUInt32LE(block.slotChecksum) === slotChecksum(blockBytes);
}

function kdfFromHeader(header: Buffer): vault.KdfParams
{
    return { blocks: header.readUInt32LE(headerOffsets.kdfBlocks), passes: header.readUInt32LE(headerOffsets.kdfPasses) };
}

function saltFromHeader(header: Buffer): Buffer
{
    return Buffer.from(header.subarray(headerOffsets.salt, headerOffsets.salt + vault.saltSize));
}

function readClockRecord(sram: Buffer, slot: number, saveCounter: number): ClockSettings
{
    const defaults = { correctionSeconds: 0, zoneMinutes: defaultZoneMinutes };
    const start = slot * slotSize + clockRecordOffset;
    const record = sram.subarray(start, start + clockRecordSize);

    if(! record.subarray(0, 4).equals(clockMagic) || record.readUInt32LE(16) !== checksum(record.subarray(0, 16)) ||
       record.readUInt32LE(4) !== saveCounter)
    {
        return defaults;
    }

    const settings = { correctionSeconds: record.readInt32LE(8), zoneMinutes: record.readInt16LE(12) };
    return clockSettingsValid(settings) ? settings : defaults;
}

// load_accounts: reads the header and the still encrypted accounts.
export function loadSave(sram: Buffer): LoadResult
{
    if(sram.length < sramSize)
    {
        throw new Error("save is smaller than 32 KB");
    }

    if(containsUnencryptedSave(sram))
    {
        return { kind: "rejected" };
    }

    let bestSlot = -1;
    let bestCounter = 0;

    for(let slot = 0; slot < slotCount; ++slot)
    {
        const candidate = sram.subarray(slot * slotSize, slot * slotSize + blockSize);

        if(slotValid(candidate))
        {
            const counter = candidate.readUInt32LE(headerOffsets.counter);

            if(bestSlot < 0 || ((counter - bestCounter) | 0) > 0)
            {
                bestSlot = slot;
                bestCounter = counter;
            }
        }
    }

    if(bestSlot >= 0)
    {
        const blockBytes = Buffer.from(sram.subarray(bestSlot * slotSize, bestSlot * slotSize + blockSize));
        const header = blockBytes.subarray(0, headerSize);
        const flags = header.readUInt32LE(headerOffsets.flags);
        const kdf = kdfFromHeader(header);

        if(! vault.kdfParamsValid(kdf))
        {
            return { kind: "empty" };
        }

        const theme = (flags & themeMask) >>> themeShift;

        return {
            kind: "encrypted",
            info: {
                legacy: false,
                activeSlot: bestSlot,
                saveCounter: bestCounter,
                customOrder: (flags & flagCustomOrder) !== 0,
                reverseOrder: (flags & flagReverseOrder) !== 0,
                theme: theme < themeCount ? theme : 0,
                clock: readClockRecord(sram, bestSlot, bestCounter),
                kdf,
                salt: saltFromHeader(header),
            },
            header: Buffer.from(header),
            mac: Buffer.from(blockBytes.subarray(block.mac, block.mac + vault.macSize)),
            ciphertext: Buffer.from(blockBytes.subarray(block.payload, blockSize)),
        };
    }

    // Encrypted version 3 save at offset 0.
    const legacy = sram.subarray(0, legacyBlockSize);
    const header = legacy.subarray(0, headerSize);
    const flags = header.readUInt32LE(headerOffsets.flags);
    const kdf = kdfFromHeader(header);

    if(magicMatches(header) && header.readInt32LE(headerOffsets.version) === 3 && (flags & flagEncrypted) &&
       vault.kdfParamsValid(kdf))
    {
        return {
            kind: "encrypted",
            info: {
                legacy: true,
                activeSlot: 0,
                saveCounter: header.readUInt32LE(headerOffsets.counter),
                customOrder: (flags & flagCustomOrder) !== 0,
                reverseOrder: false,
                theme: 0,
                clock: { correctionSeconds: 0, zoneMinutes: defaultZoneMinutes },
                kdf,
                salt: saltFromHeader(header),
            },
            header: Buffer.from(header),
            mac: Buffer.from(legacy.subarray(block.mac, block.mac + vault.macSize)),     // same offset as v4
            ciphertext: Buffer.from(legacy.subarray(legacyPayloadOffset, legacyBlockSize)),
        };
    }

    return { kind: "empty" };
}

// The label as the console shows it: up to 16 characters, anything outside printable ASCII as '?'.
function readLabel(bytes: Buffer): string
{
    let label = "";

    for(let i = 0; i < maxLabelChars && bytes[i]; ++i)
    {
        const c = bytes[i];
        label += c < 32 || c > 126 ? "?" : String.fromCharCode(c);
    }

    return label;
}

// copy_into_list: the accounts from a decrypted payload (bad entries dropped, as on the console).
export function parsePayload(plaintext: Buffer, capacity: number): Account[]
{
    const count = plaintext.readInt32LE(0);
    const accounts: Account[] = [];

    if(count < 0 || count > capacity || count > maxAccounts)
    {
        return accounts;
    }

    for(let i = 0; i < count; ++i)
    {
        const item = plaintext.subarray(4 + i * accountSize, 4 + (i + 1) * accountSize);
        const secretSize = item[accountOffsets.secretSize];

        if(secretSize === 0 || secretSize > maxSecretBytes)
        {
            continue;
        }

        accounts.push({
            label: readLabel(item.subarray(accountOffsets.label, accountOffsets.label + maxLabelChars + 1)),
            secret: Buffer.from(item.subarray(accountOffsets.secret, accountOffsets.secret + secretSize)),
        });
    }

    return accounts;
}

// Decrypts a loaded save with a derived key. null if the key is wrong.
export function decrypt(loaded: Extract<LoadResult, { kind: "encrypted" }>, key: Buffer): Account[] | null
{
    const nonce = loaded.header.subarray(headerOffsets.nonce, headerOffsets.nonce + vault.nonceSize);
    const plaintext = vault.open(key, nonce, loaded.header, loaded.ciphertext, loaded.mac);

    if(! plaintext)
    {
        return null;
    }

    try
    {
        return parsePayload(plaintext, loaded.info.legacy ? legacyMaxAccounts : maxAccounts);
    }
    finally
    {
        plaintext.fill(0);
    }
}

// A label the console can store and show: printable ASCII, 1-16 characters, no trailing spaces.
export function labelValid(label: string): boolean
{
    return label.length > 0 && label.length <= maxLabelChars && /^[\x20-\x7E]+$/.test(label) && ! label.endsWith(" ");
}

// write_block: the new SRAM contents after saving accounts, written to the other slot.
// Returns the new SRAM image and the updated info (new active slot and save counter).
// sram is the current contents; the slot that isn't written is kept as is.
export function writeSave(sram: Buffer, info: SaveInfo, key: Buffer, accounts: Account[],
                          random: (size: number) => Buffer = randomBytes): { sram: Buffer; info: SaveInfo }
{
    if(accounts.length > maxAccounts)
    {
        throw new Error("too many accounts");
    }

    const targetSlot = info.activeSlot === 0 ? 1 : 0;
    const saveCounter = (info.saveCounter + 1) >>> 0;
    const blockBytes = Buffer.alloc(blockSize);
    const header = blockBytes.subarray(0, headerSize);

    saveMagic.copy(header, headerOffsets.magic);
    header.writeInt32LE(saveVersion, headerOffsets.version);
    header.writeUInt32LE(saveCounter, headerOffsets.counter);
    header.writeUInt32LE(((info.customOrder ? flagCustomOrder : 0) | (info.reverseOrder ? flagReverseOrder : 0) |
                          ((info.theme << themeShift) & themeMask) | flagEncrypted) >>> 0, headerOffsets.flags);
    header.writeUInt32LE(info.kdf.blocks, headerOffsets.kdfBlocks);
    header.writeUInt32LE(info.kdf.passes, headerOffsets.kdfPasses);
    info.salt.copy(header, headerOffsets.salt);
    random(vault.nonceSize).copy(header, headerOffsets.nonce);

    const payload = Buffer.alloc(payloadSize);
    payload.writeInt32LE(accounts.length, 0);

    accounts.forEach((item, i) =>
    {
        if(! labelValid(item.label) || item.secret.length === 0 || item.secret.length > maxSecretBytes)
        {
            throw new Error("invalid account");
        }

        const offset = 4 + i * accountSize;
        payload.write(item.label, offset + accountOffsets.label, "latin1");
        payload[offset + accountOffsets.secretSize] = item.secret.length;
        item.secret.copy(payload, offset + accountOffsets.secret);
    });

    const nonce = header.subarray(headerOffsets.nonce, headerOffsets.nonce + vault.nonceSize);
    const { ciphertext, mac } = vault.seal(key, nonce, header, payload);
    payload.fill(0);

    mac.copy(blockBytes, block.mac);
    ciphertext.copy(blockBytes, block.payload);
    blockBytes.writeUInt32LE(slotChecksum(blockBytes), block.slotChecksum);

    const record = Buffer.alloc(clockRecordSize);
    clockMagic.copy(record, 0);
    record.writeUInt32LE(saveCounter, 4);
    record.writeInt32LE(info.clock.correctionSeconds, 8);
    record.writeInt16LE(info.clock.zoneMinutes, 12);
    record.writeUInt32LE(checksum(record.subarray(0, 16)), 16);

    const out = Buffer.from(sram);
    const slotStart = targetSlot * slotSize;
    record.copy(out, slotStart + clockRecordOffset);
    blockBytes.copy(out, slotStart);

    return { sram: out, info: { ...info, activeSlot: targetSlot, saveCounter, legacy: false } };
}

// ---- Display order (account_store.cpp display_order) ----

function lower(code: number): number
{
    return code >= 65 && code <= 90 ? code + 32 : code;
}

function compareLabels(a: string, b: string): number
{
    for(let i = 0; i < maxLabelChars; ++i)
    {
        const x = i < a.length ? lower(a.charCodeAt(i)) : 0;
        const y = i < b.length ? lower(b.charCodeAt(i)) : 0;

        if(x !== y)
        {
            return x < y ? -1 : 1;
        }

        if(! x)
        {
            break;
        }
    }

    return 0;
}

export function sortMode(info: SaveInfo): SortMode
{
    return info.customOrder ? "custom" : info.reverseOrder ? "za" : "az";
}

// Stored indexes in display order. A-Z is a stable sort; Z-A is A-Z backwards, but accounts
// with the same label keep their stored order.
export function displayOrder(accounts: Account[], mode: SortMode): number[]
{
    const indexes = accounts.map((_, i) => i);

    if(mode === "custom")
    {
        return indexes;
    }

    const sorted = indexes.sort((a, b) => compareLabels(accounts[a].label, accounts[b].label) || a - b);

    if(mode === "az")
    {
        return sorted;
    }

    const out: number[] = [];
    let end = sorted.length;

    while(end > 0)
    {
        let start = end - 1;

        while(start > 0 && compareLabels(accounts[sorted[start - 1]].label, accounts[sorted[start]].label) === 0)
        {
            --start;
        }

        out.push(...sorted.slice(start, end));
        end = start;
    }

    return out;
}
