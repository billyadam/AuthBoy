// The .srm file handling: gpSP's 128 KB file, safe writes, backups, sync conflicts, auto-lock.

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import * as format from "../server/save_format.ts";
import { SaveStore, StoreError } from "../server/store.ts";
import { account, blankSram, encrypted, makeSave, password } from "./helpers.ts";

const gpspSize = 128 * 1024;
let dir = "";
let file = "";

beforeEach(async () =>
{
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "authboy-web-"));
    file = path.join(dir, "AuthBoy.srm");
});

afterEach(async () =>
{
    await fs.rm(dir, { recursive: true, force: true });
});

// A gpSP-style .srm: the save in the first 32 KB, then 96 KB of other bytes that must be kept.
async function writeGpspFile(accounts = [account("GitHub", 1), account("aws", 2)]): Promise<Buffer>
{
    const { sram } = await makeSave(accounts);
    const bytes = Buffer.concat([sram, Buffer.alloc(gpspSize - format.sramSize, 0xFF)]);
    bytes[gpspSize - 1] = 0x42;
    await fs.writeFile(file, bytes);
    return bytes;
}

async function unlocked(): Promise<SaveStore>
{
    const store = new SaveStore(file, 60 * 1000);
    await store.refresh();
    await store.unlock(password.toLowerCase());
    return store;
}

function expectError(code: string): (error: unknown) => boolean
{
    return (error) => error instanceof StoreError && error.code === code;
}

// Waits so a rewrite gets a different mtime than the previous one.
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

test("states: missing, invalid, no save, rejected, locked", async () =>
{
    const store = new SaveStore(file, 60 * 1000);
    await store.refresh();
    assert.equal(store.state, "missing");

    await fs.writeFile(file, Buffer.alloc(1000));
    await store.refresh();
    assert.equal(store.state, "invalid");

    await tick();
    await fs.writeFile(file, blankSram(gpspSize));
    await store.refresh();
    assert.equal(store.state, "no_save");

    await tick();
    const plain = blankSram(gpspSize);
    plain.write("GBATOTP\0", 0, "latin1");
    plain.writeInt32LE(4, 8);
    plain.writeUInt32LE(0, 12);
    await fs.writeFile(file, plain);
    await store.refresh();
    assert.equal(store.state, "rejected");

    await tick();
    await writeGpspFile();
    await store.refresh();
    assert.equal(store.state, "locked");
});

test("unlock: wrong password, then the right one (case-insensitive)", async () =>
{
    await writeGpspFile();
    const store = new SaveStore(file, 60 * 1000);
    await store.refresh();
    await assert.rejects(store.unlock("WRONG123"), expectError("wrong_password"));
    await assert.rejects(store.unlock("short"), expectError("bad_password"));
    assert.equal(store.state, "locked");

    const token = await store.unlock("hunter22");
    assert.equal(store.state, "unlocked");
    assert.ok(store.sessionValid(token));
    assert.ok(! store.sessionValid("0".repeat(64)));
    assert.ok(! store.sessionValid(undefined));

    const view = store.view();
    assert.deepEqual(view.accounts.map((item) => item.label), ["aws", "GitHub"]);
    assert.match(view.accounts[0].code, /^\d{6}$/);
});

test("changes are written to the file: the console's format, 128 KB kept, .bak made", async () =>
{
    const original = await writeGpspFile();
    const store = await unlocked();

    await store.add(store.revision, "Google  ", "JBSW Y3DP EHPK 3PXP");

    const written = await fs.readFile(file);
    assert.equal(written.length, gpspSize);
    assert.deepEqual(written.subarray(format.sramSize), original.subarray(format.sramSize));
    assert.deepEqual(await fs.readFile(file + ".bak"), original);

    // Slot 0 (the old save) is untouched; the new save is in slot 1.
    assert.deepEqual(written.subarray(0, format.slotSize), original.subarray(0, format.slotSize));
    const loaded = encrypted(format.loadSave(written));
    assert.equal(loaded.info.activeSlot, 1);
    assert.equal(loaded.info.saveCounter, 2);

    const fresh = new SaveStore(file, 60 * 1000);
    await fresh.refresh();
    await fresh.unlock(password);
    assert.deepEqual(fresh.view().accounts.map((item) => item.label), ["aws", "GitHub", "Google"]);

    // No temporary files left behind.
    assert.deepEqual((await fs.readdir(dir)).sort(), ["AuthBoy.srm", "AuthBoy.srm.bak"]);
});

test("rename, change key, sort, move, delete", async () =>
{
    await writeGpspFile([account("b", 1), account("a", 2), account("c", 3)]);
    const store = await unlocked();
    const labels = () => store.view().accounts.map((item) => item.label);

    await store.rename(store.revision, 0, "z");
    assert.deepEqual(labels(), ["a", "c", "z"]);

    await assert.rejects(store.move(store.revision, 0, 1), expectError("not_custom"));
    await store.setSort(store.revision, "za");
    assert.deepEqual(labels(), ["z", "c", "a"]);
    await store.setSort(store.revision, "custom");
    assert.deepEqual(labels(), ["z", "a", "c"]);

    await store.move(store.revision, 2, -1);
    assert.deepEqual(labels(), ["z", "c", "a"]);
    await assert.rejects(store.move(store.revision, 0, -1), expectError("bad_move"));

    const before = store.view().accounts.find((item) => item.label === "a")!;
    await store.changeSecret(store.revision, before.index, "JBSWY3DPEHPK3PXP");
    const reveal = await store.reveal(store.revision, before.index, password);
    assert.equal(reveal.secret, "JBSWY3DPEHPK3PXP");
    assert.equal(reveal.uri, "otpauth://totp/a?secret=JBSWY3DPEHPK3PXP");

    await store.remove(store.revision, 0);
    assert.deepEqual(labels(), ["c", "a"]);

    const reloaded = new SaveStore(file, 60 * 1000);
    await reloaded.refresh();
    await reloaded.unlock(password);
    const view = reloaded.view();
    assert.equal(view.sort, "custom");
    assert.deepEqual(view.accounts.map((item) => item.label), ["c", "a"]);
});

test("input checks use the console's rules", async () =>
{
    await writeGpspFile();
    const store = await unlocked();
    await assert.rejects(store.add(store.revision, "   ", "JBSWY3DPEHPK3PXP"), expectError("bad_label"));
    await assert.rejects(store.add(store.revision, "x".repeat(17), "JBSWY3DPEHPK3PXP"), expectError("bad_label"));
    await assert.rejects(store.add(store.revision, "café", "JBSWY3DPEHPK3PXP"), expectError("bad_label"));
    await assert.rejects(store.add(store.revision, "ok", "JBSWY3DP"), expectError("bad_secret"));
    await assert.rejects(store.rename(store.revision, 9, "ok"), expectError("bad_index"));
    await assert.rejects(store.reveal(store.revision, 0, "WRONG123"), expectError("wrong_password"));

    // Show secret: the label is percent-encoded like the console's (otp_export.cpp).
    await store.rename(store.revision, 0, "My Bank #1");
    const index = store.view().accounts.find((item) => item.label === "My Bank #1")!.index;
    assert.equal((await store.reveal(store.revision, index, password)).uri.split("?")[0], "otpauth://totp/My%20Bank%20%231");
});

test("a synced file is picked up; a stale change is refused, not written over it", async () =>
{
    await writeGpspFile();
    const store = await unlocked();
    const oldRevision = store.revision;

    // The handheld's save arrives: same password, one more account, written by "the console".
    await tick();
    const current = await fs.readFile(file);
    const loaded = encrypted(format.loadSave(current));
    const key = (await (await import("../server/crypto.ts")).deriveKey(password, loaded.info.salt, loaded.info.kdf))!;
    const next = format.writeSave(current.subarray(0, format.sramSize), loaded.info, key,
                                  [...format.decrypt(loaded, key)!, account("Steam", 7)]);
    const synced = Buffer.from(current);
    next.sram.copy(synced);
    await fs.writeFile(file, synced);

    await assert.rejects(store.rename(oldRevision, 0, "x"), expectError("stale"));
    assert.deepEqual(await fs.readFile(file), synced);

    // Still unlocked (same password), now showing the synced accounts.
    assert.equal(store.state, "unlocked");
    assert.deepEqual(store.view().accounts.map((item) => item.label), ["aws", "GitHub", "Steam"]);
    await store.rename(store.revision, 2, "Steam Deck");
});

test("a file replaced with another password's save locks", async () =>
{
    await writeGpspFile();
    const store = await unlocked();
    await tick();

    const { sram } = await makeSave([account("x", 1)], { salt: Buffer.alloc(16, 0x77) });
    await fs.writeFile(file, Buffer.concat([sram, Buffer.alloc(gpspSize - format.sramSize, 0xFF)]));
    await store.refresh();
    assert.equal(store.state, "locked");
});

test("a refreshed save can't retarget an old account edit, delete or reveal", async () =>
{
    await writeGpspFile([account("Alpha", 1), account("Beta", 2), account("Gamma", 3)]);
    const store = await unlocked();
    const target = store.view().accounts.find((item) => item.label === "Beta")!;
    const revision = store.revision;

    // Another tab deletes Alpha, shifting Gamma into the index captured for Beta's dialog.
    const other = await unlocked();
    await other.remove(other.revision, 0);
    const saved = await fs.readFile(file);
    await store.refresh();
    assert.equal(store.view().accounts.find((item) => item.index === target.index)!.label, "Gamma");

    await assert.rejects(store.rename(revision, target.index, "Wrong account"), expectError("stale"));
    await assert.rejects(store.changeSecret(revision, target.index, "JBSWY3DPEHPK3PXP"), expectError("stale"));
    await assert.rejects(store.remove(revision, target.index), expectError("stale"));
    await assert.rejects(store.reveal(revision, target.index, password), expectError("stale"));
    assert.deepEqual(await fs.readFile(file), saved);
    assert.deepEqual(store.view().accounts.map((item) => item.label), ["Beta", "Gamma"]);
});

test("reveal detects a sync that arrives during password verification", async (t) =>
{
    await writeGpspFile([account("Alpha", 1), account("Beta", 2), account("Gamma", 3)]);
    const store = await unlocked();
    const revision = store.revision;
    const other = await unlocked();
    const refresh = store.refresh.bind(store);
    let reads = 0;

    // Place the sync at the read after the asynchronous password check, without timing a KDF.
    t.mock.method(store, "refresh", async () =>
    {
        if(++reads === 2)
        {
            await other.remove(other.revision, 0);
        }

        await refresh();
    });

    await assert.rejects(store.reveal(revision, 1, password), expectError("stale"));
    assert.equal(reads, 2);
    assert.equal((await store.reveal(store.revision, 0, password)).label, "Beta");
});

test("auto-lock after the idle time", async () =>
{
    await writeGpspFile();
    const store = new SaveStore(file, 50);
    await store.refresh();
    await store.unlock(password);
    store.touch();
    assert.equal(store.state, "unlocked");
    await new Promise((resolve) => setTimeout(resolve, 80));
    store.tick();
    assert.equal(store.state, "locked");
    assert.throws(() => store.view(), expectError("locked"));
});

test("32 KB .sav files work too", async () =>
{
    const { sram } = await makeSave([account("A", 1)]);
    await fs.writeFile(file, sram);
    const store = await unlocked();
    await store.add(store.revision, "B", "JBSWY3DPEHPK3PXP");
    assert.equal((await fs.stat(file)).size, format.sramSize);
});

test("all themes persist in the console format while preserving accounts, settings and file padding", async () =>
{
    const original = await writeGpspFile();
    const store = await unlocked();
    const before = encrypted(format.loadSave(original)).info;
    const accounts = store.view().accounts;

    for(const [index, theme] of format.themeNames.entries())
    {
        await store.setTheme(store.revision, theme);
        const written = await fs.readFile(file);
        assert.deepEqual(written.subarray(format.sramSize), original.subarray(format.sramSize));
        const loaded = encrypted(format.loadSave(written));
        assert.equal(loaded.info.theme, index);
        assert.deepEqual(loaded.info.clock, before.clock);
        assert.deepEqual(loaded.info.kdf, before.kdf);
        assert.deepEqual(loaded.info.salt, before.salt);
        assert.equal(loaded.info.customOrder, before.customOrder);
        assert.equal(loaded.info.reverseOrder, before.reverseOrder);
        const fresh = new SaveStore(file, 60 * 1000);
        await fresh.refresh();
        assert.equal(fresh.state, "locked");
        assert.equal(fresh.theme, theme);
        await fresh.unlock(password);
        assert.equal(fresh.view().theme, theme);
        assert.deepEqual(fresh.view().accounts.map(({ index, label }) => ({ index, label })),
            accounts.map(({ index, label }) => ({ index, label })));
        const secret = await fresh.reveal(fresh.revision, 0, password);
        assert.equal(secret.secret, "AEBAGBAFAYDQQCIK");
        fresh.lock();
    }
});

test("invalid, locked and stale theme changes never overwrite the save", async () =>
{
    await writeGpspFile();
    const store = await unlocked();
    const original = await fs.readFile(file);

    for(const theme of [null, 1, {}, "__proto__", "Future Theme", "phosphor"])
    {
        await assert.rejects(store.setTheme(store.revision, theme), expectError("bad_theme"));
        assert.deepEqual(await fs.readFile(file), original);
    }

    const revision = store.revision;
    const other = await unlocked();
    await other.setTheme(other.revision, "Pocket LCD");
    const synced = await fs.readFile(file);
    await assert.rejects(store.setTheme(revision, "Phosphor"), expectError("stale"));
    assert.deepEqual(await fs.readFile(file), synced);
    assert.equal(store.theme, "Pocket LCD");
    store.lock();
    await assert.rejects(store.setTheme(store.revision, "Net Link"), expectError("locked"));
    assert.deepEqual(await fs.readFile(file), synced);
});
