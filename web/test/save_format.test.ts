// The save format, following tests/store_host_test.cpp: layout, the two slots, torn writes,
// version 3 upgrades, unencrypted save rejection, clock record and display order.

import { test } from "node:test";
import assert from "node:assert/strict";

import * as vault from "../server/crypto.ts";
import * as format from "../server/save_format.ts";
import { account, blankSram, encrypted, fastKdf, makeSave, password } from "./helpers.ts";

test("layout sizes match the console's structs", () =>
{
    // static_asserts in tests/store_host_test.cpp: account 58, version 3 block 1020.
    assert.equal(format.accountSize, 58);
    assert.equal(format.legacyBlockSize, 1020);
    assert.equal(format.headerSize, 68);
    assert.equal(format.payloadSize, 4 + 256 * 58);
    assert.equal(format.blockSize, 14944);
    assert.equal(format.clockRecordOffset, 14944);
    assert.ok(format.clockRecordOffset + 20 <= format.slotSize);
});

test("a written save, read field by field at the C++ offsets", async () =>
{
    const { sram, key } = await makeSave([account("GitHub", 1)], { theme: 3, reverseOrder: true,
        clock: { correctionSeconds: -42, zoneMinutes: 330 } });

    // First save goes to slot 0 (active slot -1 -> 0).
    const slot = sram.subarray(0, format.slotSize);
    assert.equal(slot.subarray(0, 8).toString("latin1"), "GBATOTP\0");
    assert.equal(slot.readInt32LE(8), 4);
    assert.equal(slot.readUInt32LE(12), 1 | 4 | (3 << 8));             // encrypted, reverse, theme 3
    assert.equal(slot.readUInt32LE(16), 1);                             // save_counter
    assert.equal(slot.readUInt32LE(20), fastKdf.blocks);
    assert.equal(slot.readUInt32LE(24), fastKdf.passes);
    assert.deepEqual(slot.subarray(28, 44), Buffer.alloc(16, 0x5A));    // salt
    assert.equal(slot.readUInt32LE(84), 0);                             // old checksum field

    // FNV-1a of everything but slot_checksum.
    const covered = Buffer.concat([slot.subarray(0, 88), slot.subarray(92, 14944)]);
    assert.equal(slot.readUInt32LE(88), format.checksum(covered));

    // The payload decrypts with the header as additional data.
    const plaintext = vault.open(key, slot.subarray(44, 68), slot.subarray(0, 68), slot.subarray(92, 14944), slot.subarray(68, 84))!;
    assert.equal(plaintext.readInt32LE(0), 1);
    assert.equal(plaintext.subarray(4, 4 + 17).toString("latin1"), "GitHub\0\0\0\0\0\0\0\0\0\0\0");
    assert.equal(plaintext[4 + 17], 10);
    assert.deepEqual(plaintext.subarray(4 + 18, 4 + 28), account("x", 1).secret);
    assert.ok(plaintext.subarray(4 + 58).every((byte) => byte === 0));

    // Clock record after the block.
    const record = slot.subarray(14944, 14964);
    assert.equal(record.subarray(0, 4).toString("latin1"), "CLK1");
    assert.equal(record.readUInt32LE(4), 1);
    assert.equal(record.readInt32LE(8), -42);
    assert.equal(record.readInt16LE(12), 330);
    assert.equal(record.readUInt16LE(14), 0);
    assert.equal(record.readUInt32LE(16), format.checksum(record.subarray(0, 16)));

    // Slot 1 untouched.
    assert.ok(sram.subarray(format.slotSize).every((byte) => byte === 0xFF));
});

test("round trip: settings and accounts survive, slots alternate", async () =>
{
    const accounts = [account("GitHub", 1), account("aws", 50, 20), account("Google", 99, 40)];
    let { sram, info, key } = await makeSave(accounts, { customOrder: true, theme: 2,
        clock: { correctionSeconds: 3600, zoneMinutes: -300 } });

    let loaded = encrypted(format.loadSave(sram));
    assert.equal(loaded.info.activeSlot, 0);
    assert.equal(loaded.info.customOrder, true);
    assert.equal(loaded.info.reverseOrder, false);
    assert.equal(loaded.info.theme, 2);
    assert.deepEqual(loaded.info.clock, { correctionSeconds: 3600, zoneMinutes: -300 });
    assert.deepEqual(format.decrypt(loaded, key), accounts);

    const wrongKey = (await vault.deriveKey("HUNTER23", info.salt, info.kdf))!;
    assert.equal(format.decrypt(loaded, wrongKey), null);

    ({ sram, info } = format.writeSave(sram, loaded.info, key, accounts.slice(1)));
    loaded = encrypted(format.loadSave(sram));
    assert.equal(info.activeSlot, 1);
    assert.equal(loaded.info.activeSlot, 1);
    assert.equal(loaded.info.saveCounter, 2);
    assert.deepEqual(loaded.info.clock, { correctionSeconds: 3600, zoneMinutes: -300 });
    assert.deepEqual(format.decrypt(loaded, key), accounts.slice(1));

    ({ sram } = format.writeSave(sram, loaded.info, key, accounts));
    loaded = encrypted(format.loadSave(sram));
    assert.equal(loaded.info.activeSlot, 0);
    assert.equal(loaded.info.saveCounter, 3);
});

test("256 accounts fit; 257 don't", async () =>
{
    const many = Array.from({ length: 256 }, (_, i) => account(`Account ${i}`.slice(0, 16), i, 40));
    const { sram, key } = await makeSave(many);
    assert.deepEqual(format.decrypt(encrypted(format.loadSave(sram)), key), many);
    await assert.rejects(makeSave([...many, account("x", 1)]));
});

test("a torn or corrupted newer slot falls back to the older one", async () =>
{
    let { sram, key } = await makeSave([account("Old", 1)]);
    const first = encrypted(format.loadSave(sram));
    ({ sram } = format.writeSave(sram, first.info, key, [account("New", 2)]));

    const torn = Buffer.from(sram);
    torn[format.slotSize + 5000] ^= 0xFF;
    const loaded = encrypted(format.loadSave(torn));
    assert.equal(loaded.info.activeSlot, 0);
    assert.deepEqual(format.decrypt(loaded, key), [account("Old", 1)]);
});

test("save counter wrap-around: the newer slot still wins", async () =>
{
    const { sram, key, info } = await makeSave([account("A", 1)], { saveCounter: 0xFFFFFFFE });
    assert.equal(info.saveCounter, 0xFFFFFFFF);
    const next = format.writeSave(sram, info, key, [account("B", 2)]);
    assert.equal(next.info.saveCounter, 0);
    const loaded = encrypted(format.loadSave(next.sram));
    assert.equal(loaded.info.activeSlot, 1);
    assert.deepEqual(format.decrypt(loaded, key), [account("B", 2)]);
});

test("clock record from another save (older build) is ignored", async () =>
{
    const { sram, key, info } = await makeSave([account("A", 1)], { clock: { correctionSeconds: 10, zoneMinutes: 60 } });
    const copy = Buffer.from(sram);
    copy.writeUInt32LE(info.saveCounter + 5, format.clockRecordOffset + 4);
    copy.writeUInt32LE(format.checksum(copy.subarray(format.clockRecordOffset, format.clockRecordOffset + 16)),
                       format.clockRecordOffset + 16);
    assert.deepEqual(encrypted(format.loadSave(copy)).info.clock, { correctionSeconds: 0, zoneMinutes: 420 });

    // A record with a bad zone is ignored too.
    const badZone = Buffer.from(sram);
    badZone.writeInt16LE(7, format.clockRecordOffset + 12);
    badZone.writeUInt32LE(format.checksum(badZone.subarray(format.clockRecordOffset, format.clockRecordOffset + 16)),
                          format.clockRecordOffset + 16);
    assert.deepEqual(encrypted(format.loadSave(badZone)).info.clock, { correctionSeconds: 0, zoneMinutes: 420 });
    assert.ok(key);
});

test("unknown theme values read as Field Guide", async () =>
{
    const { sram } = await makeSave([account("A", 1)], { theme: 9 });
    assert.equal(encrypted(format.loadSave(sram)).info.theme, 0);
});

function unencryptedHeader(sram: Buffer, slot: number, version: number): void
{
    const offset = slot * format.slotSize;
    sram.write("GBATOTP\0", offset, "latin1");
    sram.writeInt32LE(version, offset + 8);
    sram.writeUInt32LE(0, offset + 12);
}

test("unencrypted saves are rejected, in either slot, even beside an encrypted save", async () =>
{
    for(const version of [2, 3, 4])
    {
        for(const slot of [0, 1])
        {
            const sram = blankSram();
            unencryptedHeader(sram, slot, version);
            assert.equal(format.loadSave(sram).kind, "rejected", `v${version} slot ${slot}`);
        }
    }

    const { sram } = await makeSave([account("A", 1)]);
    unencryptedHeader(sram, 1, 4);
    assert.equal(format.loadSave(sram).kind, "rejected");
});

test("blank, damaged or unusable saves load as empty", async () =>
{
    assert.equal(format.loadSave(blankSram()).kind, "empty");
    assert.equal(format.loadSave(Buffer.alloc(format.sramSize)).kind, "empty");

    const { sram } = await makeSave([account("A", 1)]);
    const damaged = Buffer.from(sram);
    damaged[100] ^= 1;
    assert.equal(format.loadSave(damaged).kind, "empty");

    assert.throws(() => format.loadSave(Buffer.alloc(1000)));
});

test("encrypted version 3 save: read, then upgraded into slot 1", async () =>
{
    const salt = Buffer.alloc(16, 0x33);
    const key = (await vault.deriveKey(password, salt, fastKdf))!;
    const sram = blankSram();

    // save_block_v3: header 68, mac @68, checksum @84, payload_v3 (count + 16 accounts) @88.
    const header = Buffer.alloc(68);
    header.write("GBATOTP\0", 0, "latin1");
    header.writeInt32LE(3, 8);
    header.writeUInt32LE(1 | 2, 12);     // encrypted, custom order
    header.writeUInt32LE(7, 16);
    header.writeUInt32LE(fastKdf.blocks, 20);
    header.writeUInt32LE(fastKdf.passes, 24);
    salt.copy(header, 28);
    Buffer.alloc(24, 0x44).copy(header, 44);

    const payload = Buffer.alloc(4 + 16 * 58);
    payload.writeInt32LE(2, 0);
    payload.write("Zeta", 4, "latin1");
    payload[4 + 17] = 3;
    Buffer.from([1, 2, 3]).copy(payload, 4 + 18);
    payload.write("alpha", 4 + 58, "latin1");
    payload[4 + 58 + 17] = 2;
    Buffer.from([9, 8]).copy(payload, 4 + 58 + 18);

    const { ciphertext, mac } = vault.seal(key, header.subarray(44, 68), header, payload);
    header.copy(sram, 0);
    mac.copy(sram, 68);
    sram.writeUInt32LE(0, 84);
    ciphertext.copy(sram, 88);

    const loaded = encrypted(format.loadSave(sram));
    assert.equal(loaded.info.legacy, true);
    assert.equal(loaded.info.customOrder, true);
    assert.equal(loaded.info.saveCounter, 7);
    const accounts = format.decrypt(loaded, key)!;
    assert.deepEqual(accounts, [{ label: "Zeta", secret: Buffer.from([1, 2, 3]) },
                                { label: "alpha", secret: Buffer.from([9, 8]) }]);

    const upgraded = format.writeSave(sram, loaded.info, key, accounts);
    assert.equal(upgraded.info.activeSlot, 1);
    assert.deepEqual(upgraded.sram.subarray(0, format.slotSize), sram.subarray(0, format.slotSize));
    const reloaded = encrypted(format.loadSave(upgraded.sram));
    assert.equal(reloaded.info.legacy, false);
    assert.equal(reloaded.info.saveCounter, 8);
    assert.deepEqual(format.decrypt(reloaded, key), accounts);
});

test("bad accounts are dropped and odd label bytes shown as '?', as on the console", async () =>
{
    const { sram, key } = await makeSave([account("A", 1), account("B", 2), account("C", 3)]);
    const loaded = encrypted(format.loadSave(sram));
    const plaintext = vault.open(key, loaded.header.subarray(44, 68), loaded.header, loaded.ciphertext, loaded.mac)!;
    plaintext[4 + 58 + 17] = 0;          // B: no secret
    plaintext[4 + 2 * 58 + 1] = 0x07;    // C: control character
    plaintext[4 + 2 * 58 + 2] = 0xE9;    //    and a non-ASCII byte
    const accounts = format.parsePayload(plaintext, 256);
    assert.deepEqual(accounts.map((item) => item.label), ["A", "C??"]);
    plaintext.writeInt32LE(17, 0);
    assert.deepEqual(format.parsePayload(plaintext, 16), []);
});

test("labels the console accepts", () =>
{
    assert.ok(format.labelValid("GitHub"));
    assert.ok(format.labelValid("a b-c.d_e@f~!#$%"));
    assert.ok(! format.labelValid(""));
    assert.ok(! format.labelValid("x".repeat(17)));
    assert.ok(! format.labelValid("trailing "));
    assert.ok(! format.labelValid("café"));
});

test("display order: A-Z stable and case-insensitive, Z-A keeps ties in stored order", () =>
{
    const items = ["beta", "Alpha", "gamma", "alpha", "Beta2", "ALPHA"].map((label, i) => account(label, i));
    assert.deepEqual(format.displayOrder(items, "custom"), [0, 1, 2, 3, 4, 5]);
    assert.deepEqual(format.displayOrder(items, "az"), [1, 3, 5, 0, 4, 2]);
    assert.deepEqual(format.displayOrder(items, "za"), [2, 4, 0, 1, 3, 5]);
});
