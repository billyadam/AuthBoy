// AuthBoy web: the page. Talks to the local server (web/server/app.ts); the server decrypts
// the .srm and computes the codes, the page only shows them.

import { encodeText } from "./qr.js";

// ---- Server API ----

type StoreState = "missing" | "invalid" | "rejected" | "no_save" | "locked" | "unlocked";
type SortMode = "az" | "za" | "custom";

interface AccountView
{
    index: number;
    label: string;
    code: string;
}

interface AccountTarget extends AccountView
{
    revision: string;
}

interface AccountsView
{
    revision: string;
    sort: SortMode;
    theme: string;
    count: number;
    max: number;
    now: number;
    period: number;
    accounts: AccountView[];
}

interface StatusResponse
{
    state: StoreState;
    file: string;
    size: number | null;
    theme: string | null;
    accounts?: AccountsView;
}

class ApiError extends Error
{
    status: number;
    code: string;
    body: Record<string, unknown>;

    constructor(status: number, body: Record<string, unknown>)
    {
        super(typeof body.message === "string" ? body.message : `Error ${status}`);
        this.status = status;
        this.code = typeof body.error === "string" ? body.error : "error";
        this.body = body;
    }
}

async function call<T>(route: string, body?: Record<string, unknown>): Promise<T>
{
    const response = await fetch(route, body === undefined ? { cache: "no-store" } : {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        cache: "no-store",
    });

    const json = await response.json().catch(() => ({}));

    if(! response.ok)
    {
        throw new ApiError(response.status, json);
    }

    return json as T;
}

// ---- Elements ----

function element<T extends HTMLElement>(id: string): T
{
    const found = document.getElementById(id);

    if(! found)
    {
        throw new Error(`#${id} missing`);
    }

    return found as T;
}

const screens = {
    message: element("screen-message"),
    unlock: element("screen-unlock"),
    list: element("screen-list"),
};

const ui = {
    favicon: element<HTMLLinkElement>("favicon"),
    clockTime: element("clock-time"),
    clockDate: element("clock-date"),
    themeName: element("theme-name"),
    themeSelect: element<HTMLSelectElement>("theme-select"),
    messageTitle: element("message-title"),
    messageText: element("message-text"),
    messageFile: element("message-file"),
    messageRetry: element<HTMLButtonElement>("message-retry"),
    unlockFile: element("unlock-file"),
    unlockForm: element<HTMLFormElement>("unlock-form"),
    unlockPassword: element<HTMLInputElement>("unlock-password"),
    unlockButton: element<HTMLButtonElement>("unlock-button"),
    unlockError: element("unlock-error"),
    unlockLogo: element("unlock-logo"),
    timeBar: element("time-bar"),
    timeLabel: element("time-label"),
    timeAscii: element("time-ascii"),
    addButton: element<HTMLButtonElement>("add-button"),
    sortSelect: element<HTMLSelectElement>("sort-select"),
    lockButton: element<HTMLButtonElement>("lock-button"),
    list: element<HTMLOListElement>("account-list"),
    emptyList: element("empty-list"),
    rowTemplate: element<HTMLTemplateElement>("row-template"),
    footerCount: element("footer-count"),
    footerFile: element("footer-file"),
    footerStatus: element("footer-status"),
    menuDialog: element<HTMLDialogElement>("menu-dialog"),
    menuTitle: element("menu-title"),
    formDialog: element<HTMLDialogElement>("form-dialog"),
    editForm: element<HTMLFormElement>("edit-form"),
    formTitle: element("form-title"),
    formText: element("form-text"),
    fieldLabel: element("field-label"),
    fieldSecret: element("field-secret"),
    fieldPassword: element("field-password"),
    inputLabel: element<HTMLInputElement>("input-label"),
    inputSecret: element<HTMLInputElement>("input-secret"),
    inputPassword: element<HTMLInputElement>("input-password"),
    formError: element("form-error"),
    formCancel: element<HTMLButtonElement>("form-cancel"),
    formSubmit: element<HTMLButtonElement>("form-submit"),
    secretDialog: element<HTMLDialogElement>("secret-dialog"),
    secretTitle: element("secret-title"),
    secretQr: element("secret-qr"),
    secretKey: element("secret-key"),
};

// ---- State ----

let status: StatusResponse | null = null;
let view: AccountsView | null = null;
let serverOffset = 0;               // server time - local time, seconds
let lastPeriod = -1;
let lastActivityPing = 0;
const accountsChangedMessage = "Accounts changed. Please select the account again.";

// Match the console's names, but use stable CSS identifiers rather than save-file indices.
const themeIds = new Map([
    ["Field Guide", "field-guide"],
    ["Classic Original", "classic"],
    ["Net Link", "net-link"],
    ["Pocket LCD", "pocket-lcd"],
    ["Phosphor", "phosphor"],
]);

function applyTheme(name: string | null): void
{
    const theme = name && themeIds.has(name) ? name : "Field Guide";
    document.documentElement.dataset.theme = themeIds.get(theme)!;
    ui.themeName.textContent = theme;
    ui.themeSelect.value = theme;
    const id = themeIds.get(theme)!;
    const icon = id === "field-guide" ? "/favicon.svg" : `/favicon-${id}.svg`;

    if(ui.favicon.getAttribute("href") !== icon)
    {
        ui.favicon.setAttribute("href", icon);
    }
}

function serverNow(): number
{
    return Date.now() / 1000 + serverOffset;
}

function showScreen(name: keyof typeof screens): void
{
    for(const [key, screen] of Object.entries(screens))
    {
        screen.hidden = key !== name;
    }
}

// The console's badge colors (src/ui.cpp, badge_0..7) picked by FNV-1a of the name.
const badgeColors = ["#3070e0", "#8060e8", "#2898f8", "#f07830", "#e04038", "#50a848", "#d058a8", "#38b0a0"];

function badgeColor(name: string): string
{
    let hash = 2166136261;

    for(let i = 0; i < name.length; ++i)
    {
        hash ^= name.charCodeAt(i) & 0xFF;
        hash = Math.imul(hash, 16777619) >>> 0;
    }

    return badgeColors[hash % 8];
}

function setFooterStatus(text: string): void
{
    ui.footerStatus.textContent = text;
}

// ---- Screens ----

function applyStatus(next: StatusResponse): void
{
    status = next;
    document.documentElement.dataset.state = next.state;
    applyTheme(next.accounts?.theme ?? next.theme);
    ui.messageFile.textContent = next.file;
    ui.unlockFile.textContent = next.file;
    ui.messageRetry.hidden = true;

    switch(next.state)
    {

    case "unlocked":
        if(next.accounts)
        {
            applyView(next.accounts);
        }

        showScreen("list");
        break;

    case "locked":
        view = null;
        ui.list.replaceChildren();
        closeDialogs();
        showScreen("unlock");

        if(document.activeElement !== ui.unlockPassword)
        {
            ui.unlockPassword.focus();
        }

        break;

    default:
        view = null;
        closeDialogs();
        showMessage(next.state);
        break;
    }
}

function showMessage(state: StoreState): void
{
    const messages: Record<string, [string, string]> = {
        missing: ["Save file not found",
                  "There's no file at SRM_PATH (web/.env). Copy the .srm from your handheld there, or fix the path and restart the server."],
        invalid: ["Not a save file",
                  "The file at SRM_PATH isn't a GBA save (it must be at least 32 KB) or can't be read."],
        rejected: ["Unencrypted save not supported",
                   "This save is from an old AuthBoy build that didn't encrypt it. It was left unchanged. Back it up and set it up again on the console."],
        no_save: ["No AuthBoy save yet",
                  "The file doesn't contain an AuthBoy save. Set a password on the console first (first-time setup), then sync the .srm here."],
    };

    const [title, text] = messages[state] ?? ["Loading...", ""];
    ui.messageTitle.textContent = title;
    ui.messageText.textContent = text;
    ui.messageRetry.hidden = false;
    showScreen("message");
}

function applyView(next: AccountsView): void
{
    const previousRevision = view?.revision;
    view = next;
    serverOffset = next.now - Date.now() / 1000;
    lastPeriod = Math.floor(next.now / next.period);
    ui.sortSelect.value = next.sort;
    applyTheme(next.theme);
    ui.addButton.disabled = next.count >= next.max;
    ui.footerCount.textContent = `${next.count} / ${next.max} accounts`;
    ui.footerFile.textContent = `${status?.file ?? ""} · theme ${next.theme}`;

    if(previousRevision && previousRevision !== next.revision)
    {
        const hadDialog = [ui.menuDialog, ui.formDialog, ui.secretDialog].some((dialog) => dialog.open);
        closeDialogs();
        setFooterStatus(hadDialog || ui.footerStatus.textContent === accountsChangedMessage
            ? accountsChangedMessage : "Updated from the file");
    }

    if(previousRevision === next.revision)
    {
        // Codes refresh in place so keyboard focus doesn't disappear every ten seconds.
        next.accounts.forEach((account, position) =>
        {
            const row = ui.list.children[position];

            if(row)
            {
                setAccountCode(row.querySelector(".row-code") as HTMLButtonElement, account);
            }
        });
    }
    else
    {
        renderList();
    }

    tick();
}

function setAccountCode(button: HTMLButtonElement, account: AccountView): void
{
    button.textContent = `${account.code.slice(0, 3)} ${account.code.slice(3)}`;
    button.dataset.code = account.code;
    button.setAttribute("aria-label", `Copy code for ${account.label}: ${button.textContent}`);
}

function renderList(): void
{
    if(! view)
    {
        return;
    }

    const custom = view.sort === "custom";
    const revision = view.revision;
    const rows = view.accounts.map((account, position) =>
    {
        const row = ui.rowTemplate.content.firstElementChild!.cloneNode(true) as HTMLLIElement;
        const badge = row.querySelector(".badge") as HTMLElement;
        badge.textContent = account.label.trim().charAt(0).toUpperCase() || "?";
        row.style.setProperty("--badge-color", badgeColor(account.label));
        badge.setAttribute("aria-hidden", "true");
        (row.querySelector(".row-name") as HTMLElement).textContent = account.label;

        const code = row.querySelector(".row-code") as HTMLButtonElement;
        setAccountCode(code, account);
        code.addEventListener("click", () => copyCode(code, code.dataset.code!));

        const up = row.querySelector(".move-up") as HTMLButtonElement;
        const down = row.querySelector(".move-down") as HTMLButtonElement;
        up.hidden = down.hidden = ! custom;
        up.disabled = position === 0;
        down.disabled = position === view!.accounts.length - 1;
        up.setAttribute("aria-label", `Move ${account.label} up`);
        down.setAttribute("aria-label", `Move ${account.label} down`);
        up.addEventListener("click", () => moveAccount(account.index, -1, revision));
        down.addEventListener("click", () => moveAccount(account.index, 1, revision));

        const menu = row.querySelector(".menu") as HTMLButtonElement;
        menu.setAttribute("aria-label", `Options for ${account.label}`);
        menu.addEventListener("click", () => openMenu({ ...account, revision }));
        return row;
    });

    ui.list.replaceChildren(...rows);
    ui.emptyList.hidden = view.accounts.length > 0;
}

async function copyCode(button: HTMLButtonElement, code: string): Promise<void>
{
    try
    {
        await navigator.clipboard.writeText(code);
        button.classList.add("copied");
        setFooterStatus("Code copied");
        setTimeout(() => button.classList.remove("copied"), 700);
    }
    catch
    {
        setFooterStatus("Couldn't copy: select the code instead");
    }
}

// ---- Clock and refresh ----

function pad(value: number): string
{
    return String(value).padStart(2, "0");
}

function tick(): void
{
    const now = new Date(serverNow() * 1000);
    ui.clockTime.textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    ui.clockDate.textContent = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

    if(! view)
    {
        return;
    }

    const seconds = serverNow();
    const remaining = view.period - Math.floor(seconds) % view.period;
    ui.timeLabel.textContent = `${remaining} s`;
    ui.timeLabel.classList.toggle("low", remaining <= 5);
    const filled = Math.ceil(remaining * 15 / view.period);
    ui.timeAscii.textContent = "#".repeat(filled) + "-".repeat(15 - filled);
    ui.timeBar.style.width = `${(remaining / view.period) * 100}%`;
    ui.timeBar.classList.toggle("warn", remaining <= 10 && remaining > 5);
    ui.timeBar.classList.toggle("low", remaining <= 5);

    if(Math.floor(seconds / view.period) !== lastPeriod)
    {
        lastPeriod = Math.floor(seconds / view.period);
        refreshAccounts(true);
    }
}

async function refreshAccounts(background: boolean): Promise<void>
{
    try
    {
        const result = await call<StatusResponse>("/api/accounts", { background });
        applyStatus(result);
    }
    catch(error)
    {
        handleError(error);
    }
}

async function refreshStatus(): Promise<void>
{
    try
    {
        const result = await call<StatusResponse>("/api/status");

        if(result.state === "unlocked")
        {
            // Unlocked on the server: this tab may not hold the session (cookie) yet.
            await refreshAccounts(true);
        }
        else
        {
            applyStatus(result);
        }
    }
    catch
    {
        ui.messageTitle.textContent = "Can't reach the server";
        ui.messageText.textContent = "Start it with npm start (in the web folder), then check again.";
        ui.messageRetry.hidden = false;
        showScreen("message");
    }
}

function handleError(error: unknown, showIn?: HTMLElement): void
{
    if(error instanceof ApiError)
    {
        if(error.code === "locked")
        {
            applyStatus({ state: "locked", file: status?.file ?? "", size: null, theme: null, ...error.body } as StatusResponse);
            return;
        }

        if(error.code === "stale" || error.code === "file_changed")
        {
            closeDialogs();
            setFooterStatus(accountsChangedMessage);
            refreshAccounts(true);
            return;
        }

        if(showIn)
        {
            showIn.textContent = error.message;
        }
        else
        {
            setFooterStatus(error.message);
        }

        return;
    }

    if(showIn)
    {
        showIn.textContent = "Can't reach the server.";
    }
    else
    {
        setFooterStatus("Can't reach the server");
    }
}

// The server locks after a few idle minutes; user activity here keeps it open.
function noteActivity(): void
{
    if(view && Date.now() - lastActivityPing > 30 * 1000)
    {
        lastActivityPing = Date.now();
        call("/api/accounts", { background: false }).catch(() => {});
    }
}

// ---- Unlock / lock ----

ui.unlockForm.addEventListener("submit", async (event) =>
{
    event.preventDefault();
    const password = ui.unlockPassword.value;

    if(password.length < 6)
    {
        ui.unlockError.textContent = "At least 6 characters";
        return;
    }

    ui.unlockButton.disabled = true;
    ui.unlockError.textContent = "Unlocking...";

    try
    {
        const result = await call<StatusResponse>("/api/unlock", { password });
        ui.unlockPassword.value = "";
        ui.unlockError.textContent = "";
        lastActivityPing = Date.now();
        applyStatus(result);
    }
    catch(error)
    {
        ui.unlockPassword.select();
        ui.unlockLogo.classList.remove("shake");
        void ui.unlockLogo.offsetWidth;
        ui.unlockLogo.classList.add("shake");

        if(error instanceof ApiError && error.code !== "locked")
        {
            ui.unlockError.textContent = error.message;

            if(error.code === "not_locked")
            {
                refreshStatus();
            }
        }
        else
        {
            ui.unlockError.textContent = "Can't reach the server.";
        }
    }
    finally
    {
        ui.unlockButton.disabled = false;
    }
});

ui.lockButton.addEventListener("click", async () =>
{
    try
    {
        applyStatus(await call<StatusResponse>("/api/lock", {}));
    }
    catch(error)
    {
        handleError(error);
    }
});

ui.messageRetry.addEventListener("click", () => refreshStatus());

// ---- Changes ----

async function change(route: string, body: Record<string, unknown>, revision: string, errorIn?: HTMLElement): Promise<boolean>
{
    if(! view)
    {
        return false;
    }

    if(view.revision !== revision)
    {
        closeDialogs();
        setFooterStatus(accountsChangedMessage);
        return false;
    }

    setFooterStatus("Saving...");

    try
    {
        const result = await call<StatusResponse>(route, { ...body, revision });

        // A response from before a lock or a synced update must not reopen the list
        // or replace the more recent save's theme.
        if(! view || view.revision !== revision)
        {
            return false;
        }

        applyStatus(result);
        setFooterStatus("Saved to file");
        return true;
    }
    catch(error)
    {
        setFooterStatus("");
        handleError(error, errorIn);
        return false;
    }
}

ui.sortSelect.addEventListener("change", () =>
{
    if(view)
    {
        change("/api/settings/sort", { sort: ui.sortSelect.value }, view.revision);
    }
});

ui.themeSelect.addEventListener("change", async () =>
{
    if(! view || ui.themeSelect.disabled)
    {
        return;
    }

    const revision = view.revision;
    const theme = ui.themeSelect.value;
    ui.themeSelect.disabled = true;

    try
    {
        // Apply only after the save succeeds; failures keep the actual saved appearance.
        await change("/api/settings/theme", { theme }, revision);
    }
    finally
    {
        ui.themeSelect.disabled = false;
        applyTheme(view?.theme ?? status?.theme ?? null);
    }
});

function moveAccount(index: number, direction: number, revision: string): void
{
    change("/api/accounts/move", { index, direction }, revision);
}

// ---- Dialogs ----

function closeDialogs(): void
{
    // close events are queued: discard their targets before closing so an old menu event
    // can't open another form after a refresh or lock.
    menuAccount = null;
    activeForm = null;

    for(const dialog of [ui.menuDialog, ui.formDialog, ui.secretDialog])
    {
        if(dialog.open)
        {
            dialog.close();
        }
    }

    clearSecret();
}

function clearSecret(): void
{
    ui.secretQr.replaceChildren();
    ui.secretKey.textContent = "";
    ui.inputPassword.value = "";
    ui.inputSecret.value = "";
}

interface FormSpec
{
    revision: string;
    title: string;
    text?: string;
    label?: string;             // shows the name field with this value
    secret?: boolean;           // shows the secret key field
    password?: boolean;         // shows the password field
    submit: string;
    danger?: boolean;
    run: (revision: string) => Promise<boolean>;
}

let activeForm: FormSpec | null = null;

function openForm(spec: FormSpec): void
{
    if(view?.revision !== spec.revision)
    {
        setFooterStatus(accountsChangedMessage);
        return;
    }

    activeForm = spec;
    ui.formTitle.textContent = spec.title;
    ui.formText.textContent = spec.text ?? "";
    ui.formError.textContent = "";
    ui.fieldLabel.hidden = spec.label === undefined;
    ui.fieldSecret.hidden = ! spec.secret;
    ui.fieldPassword.hidden = ! spec.password;
    ui.inputLabel.value = spec.label ?? "";
    ui.inputSecret.value = "";
    ui.inputPassword.value = "";
    ui.inputLabel.required = spec.label !== undefined;
    ui.inputSecret.required = !! spec.secret;
    ui.inputPassword.required = !! spec.password;
    ui.formSubmit.textContent = spec.submit;
    ui.formSubmit.className = spec.danger ? "button danger" : "button primary";
    ui.formDialog.showModal();

    const first = [ui.inputLabel, ui.inputSecret, ui.inputPassword].find((input) => ! input.closest("label")!.hidden);
    (first ?? ui.formSubmit).focus();
}

ui.editForm.addEventListener("submit", async (event) =>
{
    event.preventDefault();

    const form = activeForm;

    if(! form || ! ui.formDialog.open)
    {
        return;
    }

    ui.formSubmit.disabled = true;
    ui.formError.textContent = "";

    try
    {
        if(await form.run(form.revision) && activeForm === form)
        {
            activeForm = null;
            ui.formDialog.close();
        }
    }
    finally
    {
        ui.formSubmit.disabled = false;
    }
});

ui.formCancel.addEventListener("click", () => ui.formDialog.close());
ui.formDialog.addEventListener("close", () =>
{
    if(ui.formDialog.open)
    {
        return;
    }

    activeForm = null;
    ui.inputPassword.value = "";
    ui.inputSecret.value = "";
});

ui.addButton.addEventListener("click", () =>
{
    if(view)
    {
        openForm({
            revision: view.revision,
            title: "Add account",
            label: "",
            secret: true,
            submit: "Add",
            run: (revision) => change("/api/accounts/add", { label: ui.inputLabel.value, secret: ui.inputSecret.value }, revision, ui.formError),
        });
    }
});

let menuAccount: AccountTarget | null = null;

function openMenu(account: AccountTarget): void
{
    if(view?.revision !== account.revision)
    {
        setFooterStatus(accountsChangedMessage);
        return;
    }

    menuAccount = account;
    ui.menuTitle.textContent = account.label;
    ui.menuDialog.showModal();
}

ui.menuDialog.addEventListener("close", () =>
{
    if(ui.menuDialog.open)
    {
        return;
    }

    const account = menuAccount;
    const action = ui.menuDialog.returnValue;
    ui.menuDialog.returnValue = "";
    menuAccount = null;

    if(! account)
    {
        return;
    }

    switch(action)
    {

    case "rename":
        openForm({
            revision: account.revision,
            title: "Rename",
            label: account.label,
            submit: "Rename",
            run: (revision) => change("/api/accounts/rename", { index: account.index, label: ui.inputLabel.value }, revision, ui.formError),
        });
        break;

    case "change-key":
        openForm({
            revision: account.revision,
            title: `New secret key for ${account.label}`,
            text: "The old key is replaced and can't be shown again.",
            secret: true,
            submit: "Change key",
            run: (revision) => change("/api/accounts/change-key", { index: account.index, secret: ui.inputSecret.value }, revision, ui.formError),
        });
        break;

    case "show-secret":
        openForm({
            revision: account.revision,
            title: `Show secret: ${account.label}`,
            text: "Enter your password to show this account's key and QR Code.",
            password: true,
            submit: "Show",
            run: () => revealSecret(account),
        });
        break;

    case "delete":
        openForm({
            revision: account.revision,
            title: `Delete ${account.label}?`,
            text: "Its key is removed from the save. Make sure you can still sign in to this account another way.",
            submit: "Delete",
            danger: true,
            run: (revision) => change("/api/accounts/delete", { index: account.index }, revision, ui.formError),
        });
        break;

    default:
        break;
    }
});

async function revealSecret(account: AccountTarget): Promise<boolean>
{
    const form = activeForm;

    try
    {
        const result = await call<{ label: string; secret: string; uri: string }>("/api/accounts/reveal", {
            revision: account.revision,
            index: account.index,
            password: ui.inputPassword.value,
        });

        // Ignore a response that arrived after the dialog was cancelled, invalidated or locked.
        if(! form || activeForm !== form || ! ui.formDialog.open || view?.revision !== account.revision)
        {
            return false;
        }

        ui.secretTitle.textContent = result.label;
        ui.secretKey.textContent = result.secret.replace(/(.{4})(?=.)/g, "$1 ");
        ui.secretQr.replaceChildren(qrSvg(result.uri));
        ui.formDialog.close();
        ui.secretDialog.showModal();
        return true;
    }
    catch(error)
    {
        handleError(error, ui.formError);
        return false;
    }
}

ui.secretDialog.addEventListener("close", clearSecret);

// QR Code as an SVG: one path of dark modules on a light background with a 4-module quiet zone.
function qrSvg(text: string): SVGSVGElement | Text
{
    const qr = encodeText(text, 0, 1, 10);

    if(! qr)
    {
        return document.createTextNode("Too long for a QR Code.");
    }

    const ns = "http://www.w3.org/2000/svg";
    const side = qr.size + 8;
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", `0 0 ${side} ${side}`);
    svg.setAttribute("shape-rendering", "crispEdges");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "QR Code");

    const background = document.createElementNS(ns, "rect");
    background.setAttribute("width", String(side));
    background.setAttribute("height", String(side));
    background.setAttribute("class", "qr-background");

    let d = "";

    for(let y = 0; y < qr.size; ++y)
    {
        for(let x = 0; x < qr.size; ++x)
        {
            if(qr.module(x, y))
            {
                d += `M${x + 4} ${y + 4}h1v1h-1z`;
            }
        }
    }

    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    path.setAttribute("class", "qr-modules");
    svg.append(background, path);
    return svg;
}

// ---- Start ----

for(const type of ["pointerdown", "keydown"])
{
    document.addEventListener(type, noteActivity, { passive: true });
}

setInterval(tick, 250);

// Notices a synced file or a server-side auto-lock.
setInterval(() =>
{
    if(view)
    {
        refreshAccounts(true);
    }
    else
    {
        refreshStatus();
    }
}, 10 * 1000);

document.addEventListener("visibilitychange", () =>
{
    if(document.visibilityState === "visible")
    {
        view ? refreshAccounts(true) : refreshStatus();
    }
});

showScreen("message");
refreshStatus();
