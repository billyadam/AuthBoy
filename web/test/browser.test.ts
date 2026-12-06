// Run the actual browser script with a small DOM stand-in. Dialog close events are queued,
// as in a browser, so refreshes and delayed requests can be interleaved deterministically.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { setImmediate } from "node:timers/promises";
import * as vm from "node:vm";

type Listener = (event: { preventDefault(): void }) => unknown;
interface Request { route: string; body?: Record<string, unknown> }
interface Reply { status?: number; body: unknown }

const source = stripTypeScriptTypes(readFileSync(new URL("../public/app.ts", import.meta.url), "utf8")
    .replace(/^import \{ encodeText \} from "\.\/qr\.js";$/m, ""));

async function browser()
{
    const elements = new Map<string, TestElement>();
    const closeEvents: Array<() => Promise<void>> = [];
    const requests: Request[] = [];
    const copied: string[] = [];
    const intervals: Array<{ run: () => void; ms: number }> = [];
    let respond = async (_request: Request): Promise<Reply> => ({
        body: { state: "locked", file: "AuthBoy.srm", size: 32768, theme: "Field Guide" },
    });

    class TestElement
    {
        hidden = false;
        open = false;
        disabled = false;
        textContent = "";
        value = "";
        returnValue = "";
        style = { setProperty() {} };
        dataset: Record<string, string> = {};
        attributes = new Map<string, string>();
        classList = { add() {}, remove() {}, toggle() {} };
        children: TestElement[] = [];
        listeners = new Map<string, Listener[]>();
        selectors = new Map<string, TestElement>();
        content = { firstElementChild: { cloneNode: () => new TestElement() } };

        readonly id: string;

        constructor(id = "")
        {
            this.id = id;
        }

        addEventListener(type: string, listener: Listener): void
        {
            this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]);
        }

        setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
        getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }

        async emit(type: string): Promise<void>
        {
            for(const listener of this.listeners.get(type) ?? [])
            {
                await listener({ preventDefault() {} });
            }
        }

        showModal(): void { this.open = true; }
        close(value?: string): void
        {
            if(! this.open) return;
            this.open = false;
            if(value !== undefined) this.returnValue = value;
            closeEvents.push(() => this.emit("close"));
        }

        focus(): void { document.activeElement = this; }
        select(): void {}
        closest(): TestElement { return get(this.id.replace("input-", "field-")); }
        replaceChildren(...children: TestElement[]): void { this.children = children; }
        querySelector(selector: string): TestElement
        {
            if(! this.selectors.has(selector)) this.selectors.set(selector, new TestElement());
            return this.selectors.get(selector)!;
        }
    }

    function get(id: string): TestElement
    {
        if(! elements.has(id)) elements.set(id, new TestElement(id));
        return elements.get(id)!;
    }

    const document = {
        documentElement: new TestElement(),
        activeElement: null as TestElement | null,
        hasFocus: () => true,
        getElementById: get,
        addEventListener() {},
        createTextNode: (text: string) => Object.assign(new TestElement(), { textContent: text }),
    };
    const context = vm.createContext({
        document,
        navigator: { clipboard: { writeText: async (text: string) => { copied.push(text); } } },
        encodeText: () => null,
        setInterval(run: () => void, ms: number) { intervals.push({ run, ms }); },
        setTimeout() {},
        fetch: async (route: string, options?: { body?: string }) =>
        {
            const request = { route, body: options?.body ? JSON.parse(options.body) : undefined };
            requests.push(request);
            const reply = await respond(request);
            const status = reply.status ?? 200;
            return { ok: status >= 200 && status < 300, status, json: async () => reply.body };
        },
    });
    vm.runInContext(source, context);
    await setImmediate();  // Let the initial status request finish.
    requests.length = 0;
    const app = vm.runInContext("({ applyStatus, ui })", context) as {
        applyStatus(status: unknown): void;
        ui: Record<string, TestElement>;
    };

    function status(revision = "original", labels = ["Alpha", "Beta", "Gamma"])
    {
        return {
            state: "unlocked", file: "AuthBoy.srm", size: 32768, theme: "Field Guide",
            accounts: {
                revision, sort: "custom", theme: "Field Guide", count: labels.length, max: 256,
                now: Date.now() / 1000, period: 30,
                accounts: labels.map((label, index) => ({ index, label, code: "123456" })),
            },
        };
    }

    async function flushCloseEvents(): Promise<void>
    {
        while(closeEvents.length) await closeEvents.shift()!();
    }

    app.applyStatus(status());
    return {
        ...app, requests, status, flushCloseEvents, root: document.documentElement, copied,
        focused: () => document.activeElement,
        async poll() { intervals.find(({ ms }) => ms === 10_000)!.run(); await setImmediate(); },
        respondWith: (handler: typeof respond) => { respond = handler; },
        async select(action: string)
        {
            await app.ui.list.children[1].querySelector(".menu").emit("click");
            app.ui.menuDialog.close(action);
            await flushCloseEvents();
        },
    };
}

for(const action of ["rename", "change-key", "delete", "show-secret"])
{
    test(`a background refresh invalidates the ${action} dialog instead of targeting another account`, async () =>
    {
        const page = await browser();
        await page.select(action);
        assert.equal(page.ui.formDialog.open, true);
        page.ui.inputSecret.value = "PRIVATE KEY";
        page.ui.inputPassword.value = "PASSWORD";

        // Alpha was deleted in another tab; Beta's old index now points at Gamma.
        page.applyStatus(page.status("changed", ["Beta", "Gamma"]));
        assert.equal(page.ui.formDialog.open, false);
        assert.equal(page.ui.inputSecret.value, "");
        assert.equal(page.ui.inputPassword.value, "");
        assert.equal(page.ui.footerStatus.textContent, "Accounts changed. Please select the account again.");
        await page.flushCloseEvents();
        await page.ui.editForm.emit("submit");
        assert.equal(page.requests.length, 0);
    });

    test(`${action} submits the revision captured when the account was selected`, async () =>
    {
        const page = await browser();
        await page.select(action);
        page.applyStatus(page.status()); // A code refresh with the same revision keeps the form.
        assert.equal(page.ui.formDialog.open, true);
        page.ui.inputLabel.value = "New name";
        page.ui.inputSecret.value = "JBSWY3DPEHPK3PXP";
        page.ui.inputPassword.value = "HUNTER22";
        page.respondWith(async () => ({ body: action === "show-secret"
            ? { label: "Beta", secret: "JBSWY3DPEHPK3PXP", uri: "otpauth://totp/Beta?secret=JBSWY3DPEHPK3PXP" }
            : page.status("saved") }));

        await page.ui.editForm.emit("submit");
        assert.equal(page.requests.length, 1);
        assert.equal(page.requests[0].route, `/api/accounts/${action === "show-secret" ? "reveal" : action}`);
        assert.equal(page.requests[0].body?.revision, "original");
        assert.equal(page.requests[0].body?.index, 1);
        assert.equal(page.ui.secretDialog.open, action === "show-secret");
    });
}

test("a queued menu close event can't reopen a form after accounts change", async () =>
{
    const page = await browser();
    await page.ui.list.children[1].querySelector(".menu").emit("click");
    page.ui.menuDialog.close("delete"); // Its close handler hasn't run yet.
    page.applyStatus(page.status("changed", ["Beta", "Gamma"]));
    await page.flushCloseEvents();
    assert.equal(page.ui.menuDialog.open, false);
    assert.equal(page.ui.formDialog.open, false);
    assert.equal(page.requests.length, 0);
});

for(const transition of ["cancel", "lock", "refresh"])
{
    test(`a delayed secret response can't reopen its dialog after ${transition}`, async () =>
    {
        const page = await browser();
        await page.select("show-secret");
        page.ui.inputPassword.value = "HUNTER22";
        let finish!: (reply: Reply) => void;
        page.respondWith(() => new Promise((resolve) => { finish = resolve; }));
        const submit = page.ui.editForm.emit("submit");

        if(transition === "cancel") await page.ui.formCancel.emit("click");
        else if(transition === "lock") page.applyStatus({ state: "locked", file: "AuthBoy.srm" });
        else page.applyStatus(page.status("changed", ["Beta", "Gamma"]));
        await page.flushCloseEvents();
        finish({ body: { label: "Beta", secret: "PRIVATE", uri: "otpauth://totp/Beta?secret=PRIVATE" } });
        await submit;

        assert.equal(page.ui.secretDialog.open, false);
        assert.equal(page.ui.secretKey.textContent, "");
        assert.equal(page.ui.secretQr.children.length, 0);
    });
}

test("a stale API response closes the dialog and refreshes the account list", async () =>
{
    const page = await browser();
    await page.select("delete");
    page.respondWith(async (request) => request.route === "/api/accounts/delete"
        ? { status: 409, body: { error: "stale", message: "Accounts changed" } }
        : { body: page.status("changed", ["Beta", "Gamma"]) });
    await page.ui.editForm.emit("submit");
    await setImmediate();
    assert.equal(page.ui.formDialog.open, false);
    assert.equal(page.requests[0].body?.revision, "original");
    assert.equal(page.requests[1].route, "/api/accounts");
    assert.equal(page.ui.list.children.length, 2);
    assert.equal(page.ui.footerStatus.textContent, "Accounts changed. Please select the account again.");
});

for(const [theme, id] of [["Field Guide", "field-guide"], ["Classic Original", "classic"],
    ["Net Link", "net-link"], ["Pocket LCD", "pocket-lcd"], ["Phosphor", "phosphor"]])
{
    test(`${theme} applies to locked and unlocked screens and follows a synced save`, async () =>
    {
        const page = await browser();
        page.applyStatus({ state: "locked", file: "AuthBoy.srm", size: 32768, theme });
        assert.equal(page.root.dataset.theme, id);
        assert.equal(page.root.dataset.state, "locked");
        assert.equal(page.ui.themeName.textContent, theme);
        assert.equal(page.ui.favicon.getAttribute("href"), id === "field-guide" ? "/favicon.svg" : `/favicon-${id}.svg`);
        const next = page.status("synced");
        next.theme = next.accounts.theme = theme;
        page.applyStatus(next);
        assert.equal(page.root.dataset.theme, id);
        assert.equal(page.ui.themeSelect.value, theme);
        page.applyStatus(page.status("changed-back"));
        assert.equal(page.root.dataset.theme, "field-guide");
    });
}

test("unknown and missing save themes safely fall back to Field Guide", async () =>
{
    const page = await browser();

    for(const theme of ["Future Theme", "__proto__", null])
    {
        page.applyStatus({ state: "locked", file: "AuthBoy.srm", theme });
        assert.equal(page.root.dataset.theme, "field-guide");
        assert.equal(page.ui.themeName.textContent, "Field Guide");
    }
});

test("theme changes save the current revision, apply after success and prevent duplicate submissions", async () =>
{
    const page = await browser();
    let finish!: (reply: Reply) => void;
    page.respondWith(() => new Promise((resolve) => { finish = resolve; }));
    page.ui.themeSelect.value = "Phosphor";
    const save = page.ui.themeSelect.emit("change");
    assert.equal(page.ui.themeSelect.disabled, true);
    assert.equal(page.root.dataset.theme, "field-guide");
    await page.ui.themeSelect.emit("change");
    assert.equal(page.requests.length, 1);
    assert.equal(page.requests[0].route, "/api/settings/theme");
    assert.equal(page.requests[0].body?.theme, "Phosphor");
    assert.equal(page.requests[0].body?.revision, "original");
    const next = page.status("saved");
    next.theme = next.accounts.theme = "Phosphor";
    finish({ body: next });
    await save;
    assert.equal(page.root.dataset.theme, "phosphor");
    assert.equal(page.ui.themeSelect.value, "Phosphor");
    assert.equal(page.ui.themeSelect.disabled, false);
});

test("a failed theme save restores the saved selection and keeps the appearance", async () =>
{
    const page = await browser();
    page.respondWith(async () => ({ status: 500, body: { error: "write_failed", message: "Couldn't save the file" } }));
    page.ui.themeSelect.value = "Net Link";
    await page.ui.themeSelect.emit("change");
    assert.equal(page.ui.themeSelect.value, "Field Guide");
    assert.equal(page.root.dataset.theme, "field-guide");
    assert.equal(page.ui.themeSelect.disabled, false);
    assert.equal(page.ui.footerStatus.textContent, "Couldn't save the file");
});

for(const transition of ["lock", "sync"])
{
    test(`a delayed theme response cannot replace the screen after ${transition}`, async () =>
    {
        const page = await browser();
        let finish!: (reply: Reply) => void;
        page.respondWith(() => new Promise((resolve) => { finish = resolve; }));
        page.ui.themeSelect.value = "Phosphor";
        const saving = page.ui.themeSelect.emit("change");
        const saved = page.status("saved");
        saved.theme = saved.accounts.theme = "Phosphor";
        const synced = page.status("synced");
        synced.theme = synced.accounts.theme = "Pocket LCD";
        page.applyStatus(transition === "sync" ? synced : { state: "locked", file: "AuthBoy.srm", theme: "Pocket LCD" });
        finish({ body: saved });
        await saving;
        assert.equal(page.root.dataset.theme, "pocket-lcd");
        assert.equal(page.root.dataset.state, transition === "lock" ? "locked" : "unlocked");
        assert.equal(page.ui.themeSelect.value, "Pocket LCD");
        assert.equal(page.ui.themeSelect.disabled, false);
    });
}

test("code refresh preserves keyboard focus and copies the new code", async () =>
{
    const page = await browser();
    const row = page.ui.list.children[0];
    const button = row.querySelector(".row-code");
    button.focus();
    const next = page.status();
    next.accounts.accounts[0].code = "654321";
    page.applyStatus(next);
    assert.equal(page.ui.list.children[0], row);
    assert.equal(page.focused(), button);
    assert.equal(button.textContent, "654 321");
    assert.equal(button.attributes.get("aria-label"), "Copy code for Alpha: 654 321");
    await button.emit("click");
    assert.deepEqual(page.copied, ["654321"]);
});

test("a focused locked page picks up the theme from a synced save", async () =>
{
    const page = await browser();
    page.applyStatus({ state: "locked", file: "AuthBoy.srm", theme: "Field Guide" });
    page.respondWith(async () => ({ body: { state: "locked", file: "AuthBoy.srm", theme: "Net Link" } }));
    await page.poll();
    assert.equal(page.requests[0].route, "/api/status");
    assert.equal(page.root.dataset.theme, "net-link");
    assert.equal(page.root.dataset.state, "locked");
});
