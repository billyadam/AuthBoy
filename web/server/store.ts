// The .srm file and the unlocked accounts.
//
// The file is re-read whenever it changes on disk (e.g. a sync brought in the handheld's
// version). Every change is written straight away: to a temporary file that then replaces
// the .srm, after keeping the previous version as .srm.bak. A write is refused if the file
// changed since it was last read, so a newer synced file is never overwritten.
//
// Only the first 32 KB (AuthBoy's SRAM) are changed. gpSP's .srm is 128 KB; the rest of the
// file is kept byte for byte, so its size never changes.

import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import * as vault from "./crypto.ts";
import * as format from "./save_format.ts";
import { parseSecret, base32Encode, totp, period } from "./totp.ts";

const maxFileSize = 1024 * 1024;

export type StoreState =
    | "missing"         // no file at SRM_PATH
    | "invalid"         // not a save file (wrong size, unreadable)
    | "rejected"        // unencrypted save: never touched
    | "no_save"         // no AuthBoy save in the file yet
    | "locked"
    | "unlocked";

export class StoreError extends Error
{
    status: number;
    code: string;

    constructor(status: number, code: string, message: string)
    {
        super(message);
        this.status = status;
        this.code = code;
    }
}

interface FileSnapshot
{
    bytes: Buffer;
    size: number;
}

export interface AccountView
{
    index: number;      // stored index
    label: string;
    code: string;       // "123456"
}

export interface AccountsView
{
    revision: string;
    sort: format.SortMode;
    theme: string;
    count: number;
    max: number;
    now: number;        // server time, seconds
    period: number;
    accounts: AccountView[];    // display order
}

export class SaveStore
{
    readonly filePath: string;
    readonly lockAfterMs: number;

    private file: FileSnapshot | null = null;
    private fileError: StoreState | null = null;
    private loaded: format.LoadResult | null = null;

    private key: Buffer | null = null;
    private accounts: format.Account[] | null = null;
    private info: format.SaveInfo | null = null;
    private session: Buffer | null = null;
    private lastActivity = 0;
    private busy = false;

    constructor(filePath: string, lockAfterMs: number)
    {
        this.filePath = filePath;
        this.lockAfterMs = lockAfterMs;
    }

    // ---- File ----

    private async readSnapshot(): Promise<FileSnapshot | StoreState>
    {
        let handle;

        try
        {
            handle = await fs.open(this.filePath, "r");
        }
        catch(error)
        {
            return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "invalid";
        }

        try
        {
            const stat = await handle.stat();

            if(! stat.isFile() || stat.size < format.sramSize || stat.size > maxFileSize)
            {
                return "invalid";
            }

            const bytes = await handle.readFile();
            return { bytes, size: bytes.length };
        }
        finally
        {
            await handle.close();
        }
    }

    // Re-reads the file if it changed. Unlocked accounts follow the new contents when the
    // password is the same (same salt and settings); otherwise the store locks.
    async refresh(): Promise<void>
    {
        this.autoLock();

        // Always read: the file is small (at most 1 MB, usually 32 or 128 KB) and timestamps
        // can be too coarse to notice a quick sync.
        const snapshot = await this.readSnapshot();

        if(typeof snapshot === "string")
        {
            this.file = null;
            this.fileError = snapshot;
            this.loaded = null;
            this.lock();
            return;
        }

        const sameContents = this.file && this.file.bytes.subarray(0, format.sramSize)
            .equals(snapshot.bytes.subarray(0, format.sramSize));
        this.file = snapshot;
        this.fileError = null;

        if(sameContents)
        {
            return;
        }

        this.loaded = format.loadSave(snapshot.bytes);

        if(this.key && this.loaded.kind === "encrypted" && this.info &&
           this.loaded.info.salt.equals(this.info.salt) &&
           this.loaded.info.kdf.blocks === this.info.kdf.blocks && this.loaded.info.kdf.passes === this.info.kdf.passes)
        {
            const accounts = format.decrypt(this.loaded, this.key);

            if(accounts)
            {
                this.setAccounts(accounts);
                this.info = this.loaded.info;
                return;
            }
        }

        this.lock();
    }

    get state(): StoreState
    {
        if(this.fileError)
        {
            return this.fileError;
        }

        if(! this.loaded)
        {
            return "missing";
        }

        if(this.loaded.kind === "rejected")
        {
            return "rejected";
        }

        if(this.loaded.kind === "empty")
        {
            return "no_save";
        }

        return this.key ? "unlocked" : "locked";
    }

    get fileName(): string
    {
        return path.basename(this.filePath);
    }

    get fileSize(): number | null
    {
        return this.file ? this.file.size : null;
    }

    get theme(): string | null
    {
        return this.loaded?.kind === "encrypted" ? format.themeNames[this.loaded.info.theme] : null;
    }

    get revision(): string
    {
        return this.file ? createHash("sha256").update(this.file.bytes.subarray(0, format.sramSize)).digest("hex").slice(0, 16) : "";
    }

    // Writes new SRAM contents, keeping the rest of the file. Refuses if the file changed on disk.
    private async writeSram(sram: Buffer): Promise<void>
    {
        if(! this.file)
        {
            throw new StoreError(409, "file_changed", "The save file is gone; reload.");
        }

        const current = await this.readSnapshot();

        if(typeof current === "string" || ! current.bytes.equals(this.file.bytes))
        {
            throw new StoreError(409, "file_changed", "The save file changed on disk. Reloaded it: try again.");
        }

        const bytes = Buffer.from(current.bytes);
        sram.copy(bytes, 0, 0, format.sramSize);

        const stat = await fs.stat(this.filePath);
        const temp = path.join(path.dirname(this.filePath), `.${path.basename(this.filePath)}.authboy-${randomBytes(4).toString("hex")}`);
        const handle = await fs.open(temp, "wx", stat.mode & 0o777);

        try
        {
            await handle.writeFile(bytes);
            await handle.sync();
        }
        catch(error)
        {
            await handle.close();
            await fs.rm(temp, { force: true });
            throw error;
        }

        await handle.close();

        try
        {
            await fs.copyFile(this.filePath, `${this.filePath}.bak`);
            await fs.rename(temp, this.filePath);
        }
        catch(error)
        {
            await fs.rm(temp, { force: true });
            throw error;
        }

        this.file = { bytes, size: bytes.length };
        this.loaded = format.loadSave(bytes);
    }

    // ---- Session ----

    private setAccounts(accounts: format.Account[]): void
    {
        this.wipeAccounts();
        this.accounts = accounts;
    }

    private wipeAccounts(): void
    {
        for(const item of this.accounts ?? [])
        {
            item.secret.fill(0);
        }

        this.accounts = null;
    }

    lock(): void
    {
        this.key?.fill(0);
        this.key = null;
        this.session?.fill(0);
        this.session = null;
        this.info = null;
        this.wipeAccounts();
    }

    private autoLock(): void
    {
        if(this.key && Date.now() - this.lastActivity > this.lockAfterMs)
        {
            this.lock();
        }
    }

    // Called by a timer so the key doesn't outlive the idle time even without requests.
    tick(): void
    {
        this.autoLock();
    }

    sessionValid(token: string | undefined): boolean
    {
        if(! this.session || ! token || ! /^[0-9a-f]{64}$/.test(token))
        {
            return false;
        }

        return vault.keysEqual(Buffer.from(token, "hex"), this.session);
    }

    touch(): void
    {
        if(this.key)
        {
            this.lastActivity = Date.now();
        }
    }

    private async withBusy<T>(work: () => Promise<T>): Promise<T>
    {
        if(this.busy)
        {
            throw new StoreError(429, "busy", "Still checking the previous password.");
        }

        this.busy = true;

        try
        {
            return await work();
        }
        finally
        {
            this.busy = false;
        }
    }

    // Returns the new session token.
    async unlock(password: string): Promise<string>
    {
        return this.withBusy(async () =>
        {
            await this.refresh();

            if(this.loaded?.kind !== "encrypted")
            {
                throw new StoreError(409, "not_locked", "There's no encrypted save to unlock.");
            }

            const loaded = this.loaded;

            if(! vault.normalizePassword(password))
            {
                throw new StoreError(400, "bad_password", "Passwords are 6-16 letters and digits.");
            }

            const key = await vault.deriveKey(password, loaded.info.salt, loaded.info.kdf);
            const accounts = key ? format.decrypt(loaded, key) : null;

            if(! key || ! accounts)
            {
                key?.fill(0);
                throw new StoreError(401, "wrong_password", "Wrong password");
            }

            // The file may have changed while Argon2 ran.
            if(this.loaded !== loaded)
            {
                key.fill(0);
                accounts.forEach((item) => item.secret.fill(0));
                throw new StoreError(409, "file_changed", "The save file changed on disk. Try again.");
            }

            this.lock();
            this.key = key;
            this.info = loaded.info;
            this.setAccounts(accounts);
            this.session = randomBytes(32);
            this.lastActivity = Date.now();
            return this.session.toString("hex");
        });
    }

    private async checkPassword(password: string): Promise<void>
    {
        await this.withBusy(async () =>
        {
            const info = this.requireUnlocked().info;
            const key = vault.normalizePassword(password) ? await vault.deriveKey(password, info.salt, info.kdf) : null;
            const ok = key !== null && this.key !== null && vault.keysEqual(key, this.key);
            key?.fill(0);

            if(! ok)
            {
                throw new StoreError(401, "wrong_password", "Wrong password");
            }
        });
    }

    private requireUnlocked(): { key: Buffer; accounts: format.Account[]; info: format.SaveInfo }
    {
        if(! this.key || ! this.accounts || ! this.info)
        {
            throw new StoreError(401, "locked", "Locked");
        }

        return { key: this.key, accounts: this.accounts, info: this.info };
    }

    // ---- Accounts ----

    view(): AccountsView
    {
        const { accounts, info } = this.requireUnlocked();
        const now = Date.now() / 1000;
        const mode = format.sortMode(info);

        return {
            revision: this.revision,
            sort: mode,
            theme: format.themeNames[info.theme],
            count: accounts.length,
            max: format.maxAccounts,
            now,
            period,
            accounts: format.displayOrder(accounts, mode).map((index) => ({
                index,
                label: accounts[index].label,
                code: String(totp(accounts[index].secret, now)).padStart(6, "0"),
            })),
        };
    }

    // Applies a change to a copy of the accounts and settings, saves it, then keeps it.
    private async change(revision: string, edit: (accounts: format.Account[], info: format.SaveInfo) => void): Promise<void>
    {
        await this.refresh();
        const { key, accounts, info } = this.requireUnlocked();

        this.checkRevision(revision);

        const nextAccounts = accounts.map((item) => ({ label: item.label, secret: Buffer.from(item.secret) }));
        const nextInfo = { ...info };

        try
        {
            edit(nextAccounts, nextInfo);
        }
        catch(error)
        {
            nextAccounts.forEach((item) => item.secret.fill(0));
            throw error;
        }

        const result = format.writeSave(this.file!.bytes.subarray(0, format.sramSize), nextInfo, key, nextAccounts);
        await this.writeSram(result.sram);
        this.info = result.info;
        this.setAccounts(nextAccounts);
    }

    private static checkIndex(accounts: format.Account[], index: unknown): number
    {
        if(typeof index !== "number" || ! Number.isInteger(index) || index < 0 || index >= accounts.length)
        {
            throw new StoreError(400, "bad_index", "No such account.");
        }

        return index;
    }

    private static checkLabel(label: unknown): string
    {
        const trimmed = typeof label === "string" ? label.replace(/ +$/, "") : "";

        if(trimmed.length === 0)
        {
            throw new StoreError(400, "bad_label", "Enter a name first");
        }

        if(! format.labelValid(trimmed))
        {
            throw new StoreError(400, "bad_label", "Names are 1-16 characters: letters, digits, spaces and symbols (no accents or emoji)");
        }

        return trimmed;
    }

    private static checkSecret(secret: unknown): Buffer
    {
        const result = parseSecret(typeof secret === "string" ? secret : "");

        if("error" in result)
        {
            throw new StoreError(400, "bad_secret", result.error);
        }

        return result.secret;
    }

    // Returns the new account's stored index.
    async add(revision: string, label: unknown, secret: unknown): Promise<number>
    {
        const name = SaveStore.checkLabel(label);
        const key = SaveStore.checkSecret(secret);
        let index = -1;

        await this.change(revision, (accounts) =>
        {
            if(accounts.length >= format.maxAccounts)
            {
                throw new StoreError(400, "full", "The list is full (256 accounts).");
            }

            index = accounts.push({ label: name, secret: key }) - 1;
        });

        return index;
    }

    async rename(revision: string, index: unknown, label: unknown): Promise<void>
    {
        const name = SaveStore.checkLabel(label);
        await this.change(revision, (accounts) =>
        {
            accounts[SaveStore.checkIndex(accounts, index)].label = name;
        });
    }

    async changeSecret(revision: string, index: unknown, secret: unknown): Promise<void>
    {
        const key = SaveStore.checkSecret(secret);
        await this.change(revision, (accounts) =>
        {
            const item = accounts[SaveStore.checkIndex(accounts, index)];
            item.secret.fill(0);
            item.secret = key;
        });
    }

    async remove(revision: string, index: unknown): Promise<void>
    {
        await this.change(revision, (accounts) =>
        {
            const [removed] = accounts.splice(SaveStore.checkIndex(accounts, index), 1);
            removed.secret.fill(0);
        });
    }

    // Custom order only, like the console: swaps with the neighbor above (-1) or below (+1).
    async move(revision: string, index: unknown, direction: unknown): Promise<void>
    {
        await this.change(revision, (accounts, info) =>
        {
            if(! info.customOrder)
            {
                throw new StoreError(400, "not_custom", "Switch the sort order to Custom to move accounts.");
            }

            const from = SaveStore.checkIndex(accounts, index);
            const to = from + (direction === -1 ? -1 : direction === 1 ? 1 : 0);

            if(to === from || to < 0 || to >= accounts.length)
            {
                throw new StoreError(400, "bad_move", "Can't move there.");
            }

            [accounts[from], accounts[to]] = [accounts[to], accounts[from]];
        });
    }

    async setSort(revision: string, mode: unknown): Promise<void>
    {
        if(mode !== "az" && mode !== "za" && mode !== "custom")
        {
            throw new StoreError(400, "bad_sort", "Unknown sort order.");
        }

        await this.change(revision, (_, info) =>
        {
            info.customOrder = mode === "custom";
            info.reverseOrder = mode === "za";
        });
    }

    async setTheme(revision: string, theme: unknown): Promise<void>
    {
        const index = typeof theme === "string" ? format.themeNames.indexOf(theme) : -1;

        if(index < 0)
        {
            throw new StoreError(400, "bad_theme", "Unknown theme.");
        }

        await this.change(revision, (_, info) =>
        {
            info.theme = index;
        });
    }

    private checkRevision(revision: string): void
    {
        if(revision !== this.revision)
        {
            throw new StoreError(409, "stale", "The accounts changed (another tab, or a synced file). Reloaded: try again.");
        }
    }

    // Show secret: the password again, then the otpauth:// link and the Base32 key.
    async reveal(revision: string, index: unknown, password: unknown): Promise<{ label: string; secret: string; uri: string }>
    {
        await this.refresh();
        this.requireUnlocked();
        this.checkRevision(revision);
        await this.checkPassword(typeof password === "string" ? password : "");
        // Password derivation yields: a tab or sync may have changed the account at this index.
        await this.refresh();
        const { accounts } = this.requireUnlocked();
        this.checkRevision(revision);
        const item = accounts[SaveStore.checkIndex(accounts, index)];
        const secret = base32Encode(item.secret);
        const label = item.label.replace(/[^A-Za-z0-9\-._~@]/g,
            (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
        return { label: item.label, secret, uri: `otpauth://totp/${label}?secret=${secret}` };
    }
}

export async function fileWritable(filePath: string): Promise<boolean>
{
    try
    {
        await fs.access(filePath, fsConstants.W_OK);
        await fs.access(path.dirname(filePath), fsConstants.W_OK);
        return true;
    }
    catch
    {
        return false;
    }
}
