// The HTTP server: request checks (host, origin, session cookie), the page and the API.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { createApp } from "../server/app.ts";
import { SaveStore } from "../server/store.ts";
import { account, makeSave, password } from "./helpers.ts";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public");
let dir = "";
let server: http.Server;
let port = 0;
let origin = "";

async function freePort(): Promise<number>
{
    return new Promise((resolve) =>
    {
        const probe = net.createServer().listen(0, "127.0.0.1", () =>
        {
            const { port: free } = probe.address() as net.AddressInfo;
            probe.close(() => resolve(free));
        });
    });
}

interface Reply
{
    status: number;
    headers: http.IncomingHttpHeaders;
    body: string;
    json: Record<string, any>;
}

function request(method: string, route: string, options: { body?: unknown; headers?: Record<string, string> } = {}): Promise<Reply>
{
    return new Promise((resolve, reject) =>
    {
        const body = options.body === undefined ? undefined : JSON.stringify(options.body);
        const req = http.request({
            host: "127.0.0.1",
            port,
            method,
            path: route,
            headers: {
                Host: `localhost:${port}`,
                ...(body ? { "Content-Type": "application/json", Origin: origin } : {}),
                ...options.headers,
            },
        }, (res) =>
        {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => text += chunk);
            res.on("end", () =>
            {
                let json = {};

                try
                {
                    json = JSON.parse(text);
                }
                catch
                {
                    // not JSON
                }

                resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text, json });
            });
        });

        req.on("error", reject);
        req.end(body);
    });
}

function cookieFrom(reply: Reply): string
{
    const header = reply.headers["set-cookie"]?.[0] ?? "";
    return header.split(";")[0];
}

before(async () =>
{
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "authboy-web-app-"));
    const file = path.join(dir, "AuthBoy.srm");
    const { sram } = await makeSave([account("GitHub", 1)]);
    await fs.writeFile(file, Buffer.concat([sram, Buffer.alloc(96 * 1024, 0xFF)]));

    port = await freePort();
    origin = `http://localhost:${port}`;
    const store = new SaveStore(file, 60 * 1000);
    await store.refresh();
    server = createApp(store, { port, publicDir });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
});

after(async () =>
{
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
});

test("serves the page with security headers; TypeScript is served as JavaScript", async () =>
{
    const page = await request("GET", "/");
    assert.equal(page.status, 200);
    assert.match(page.headers["content-security-policy"] ?? "", /script-src 'self'/);
    assert.equal(page.headers["x-content-type-options"], "nosniff");
    assert.match(page.body, /<title>AuthBoy<\/title>/);

    const script = await request("GET", "/app.js");
    assert.equal(script.status, 200);
    assert.match(script.headers["content-type"] ?? "", /javascript/);
    assert.doesNotMatch(script.body, /interface AccountView/);
    assert.match(script.body, /import \{ encodeText \} from "\.\/qr\.js"/);

    const qr = await request("GET", "/qr.js");
    assert.equal(qr.status, 200);
    assert.doesNotMatch(qr.body, /: number\b/);

    assert.equal((await request("GET", "/server/store.ts")).status, 404);
    assert.equal((await request("GET", "/../.env")).status, 404);
});

test("other host names are refused (DNS rebinding)", async () =>
{
    const reply = await request("GET", "/api/status", { headers: { Host: `evil.example:${port}` } });
    assert.equal(reply.status, 421);
});

test("changes need a same-origin JSON POST", async () =>
{
    const noOrigin = await request("POST", "/api/unlock", { body: { password }, headers: { Origin: "" } });
    assert.equal(noOrigin.status, 403);

    const otherOrigin = await request("POST", "/api/unlock", { body: { password }, headers: { Origin: "http://evil.example" } });
    assert.equal(otherOrigin.status, 403);

    const form = await request("POST", "/api/unlock", { headers: { Origin: origin, "Content-Type": "text/plain" } });
    assert.equal(form.status, 415);

    assert.equal((await request("GET", "/api/accounts")).status, 405);
});

test("unlock, session cookie, change, lock", async () =>
{
    const status = await request("GET", "/api/status");
    assert.deepEqual(status.json, { state: "locked", file: "AuthBoy.srm", size: 128 * 1024, theme: "Field Guide" });

    const wrong = await request("POST", "/api/unlock", { body: { password: "WRONG123" } });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.json.error, "wrong_password");

    const unlocked = await request("POST", "/api/unlock", { body: { password } });
    assert.equal(unlocked.status, 200);
    assert.equal(unlocked.json.state, "unlocked");
    assert.deepEqual(unlocked.json.accounts.accounts.map((item: { label: string }) => item.label), ["GitHub"]);
    const setCookie = unlocked.headers["set-cookie"]?.[0] ?? "";
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const cookie = cookieFrom(unlocked);

    // Without the cookie: locked.
    const noCookie = await request("POST", "/api/accounts", { body: {} });
    assert.equal(noCookie.status, 401);
    assert.equal(noCookie.json.error, "locked");

    const accounts = await request("POST", "/api/accounts", { body: {}, headers: { Cookie: cookie } });
    assert.equal(accounts.status, 200);
    assert.equal(accounts.headers["cache-control"], "no-store");
    const revision = accounts.json.accounts.revision;

    const added = await request("POST", "/api/accounts/add", {
        body: { revision, label: "Google", secret: "JBSWY3DPEHPK3PXP" }, headers: { Cookie: cookie } });
    assert.equal(added.status, 200);
    assert.deepEqual(added.json.accounts.accounts.map((item: { label: string }) => item.label), ["GitHub", "Google"]);

    const stale = await request("POST", "/api/accounts/delete", { body: { revision, index: 0 }, headers: { Cookie: cookie } });
    assert.equal(stale.status, 409);

    const reveal = await request("POST", "/api/accounts/reveal", {
        body: { revision: added.json.accounts.revision, index: added.json.added, password }, headers: { Cookie: cookie } });
    assert.equal(reveal.json.secret, "JBSWY3DPEHPK3PXP");

    const locked = await request("POST", "/api/lock", { body: {}, headers: { Cookie: cookie } });
    assert.equal(locked.json.state, "locked");
    assert.equal((await request("POST", "/api/accounts", { body: {}, headers: { Cookie: cookie } })).status, 401);
});

test("oversized and malformed bodies are refused", async () =>
{
    const big = await request("POST", "/api/unlock", { body: { password: "x".repeat(20000) } });
    assert.equal(big.status, 413);

    const array = await request("POST", "/api/unlock", { body: [1, 2] });
    assert.equal(array.status, 400);
});

test("reveal requires a current revision and stale account actions don't touch the replacement account", async () =>
{
    const file = path.join(dir, "AuthBoy.srm");
    const { sram } = await makeSave([account("Alpha", 1), account("Beta", 2), account("Gamma", 3)]);
    await fs.writeFile(file, Buffer.concat([sram, Buffer.alloc(96 * 1024, 0xFF)]));
    const unlocked = await request("POST", "/api/unlock", { body: { password } });
    const cookie = cookieFrom(unlocked);
    const revision = unlocked.json.accounts.revision;
    const headers = { Cookie: cookie };

    // A second tab removes Alpha; Beta's old index now addresses Gamma.
    const removed = await request("POST", "/api/accounts/delete", { body: { revision, index: 0 }, headers });
    assert.equal(removed.status, 200);
    const saved = await fs.readFile(file);

    for(const [route, fields] of [
        ["rename", { label: "Wrong account" }],
        ["change-key", { secret: "JBSWY3DPEHPK3PXP" }],
        ["delete", {}],
        ["reveal", { password }],
    ] as const)
    {
        const reply = await request("POST", `/api/accounts/${route}`, {
            body: { revision, index: 1, ...fields }, headers });
        assert.equal(reply.status, 409, route);
        assert.equal(reply.json.error, "stale", route);
        assert.equal(reply.json.secret, undefined);
    }

    const missing = await request("POST", "/api/accounts/reveal", { body: { index: 0, password }, headers });
    assert.equal(missing.status, 409);
    assert.equal(missing.json.error, "stale");

    const current = await request("POST", "/api/accounts/reveal", {
        body: { revision: removed.json.accounts.revision, index: 0, password }, headers });
    assert.equal(current.status, 200);
    assert.equal(current.json.label, "Beta");
    assert.deepEqual(await fs.readFile(file), saved);
});
