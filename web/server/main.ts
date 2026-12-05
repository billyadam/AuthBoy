// AuthBoy web: a local server for the console's .srm save.
//   npm start   (reads web/.env: SRM_PATH, PORT, LOCK_MINUTES, EXTERNAL_ORIGIN)
//
// Listens on 127.0.0.1 only. Decryption happens here; the browser only gets the names and
// current codes, plus a secret when Show secret is confirmed with the password.

import { existsSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { createApp, normalizeExternalOrigin } from "./app.ts";
import { SaveStore, fileWritable } from "./store.ts";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envFile = path.join(webDir, ".env");

if(existsSync(envFile))
{
    process.loadEnvFile(envFile);
}

function fail(message: string): never
{
    console.error(message);
    process.exit(1);
}

const srmPath = process.env.SRM_PATH?.trim();

if(! srmPath)
{
    fail(`SRM_PATH isn't set. Copy web/.env.example to web/.env and set the path of your .srm file.`);
}

const port = Number(process.env.PORT ?? 8787);
const lockMinutes = Number(process.env.LOCK_MINUTES ?? 5);

if(! Number.isInteger(port) || port < 1 || port > 65535)
{
    fail(`PORT must be a number from 1 to 65535 (got "${process.env.PORT}").`);
}

if(! Number.isFinite(lockMinutes) || lockMinutes <= 0)
{
    fail(`LOCK_MINUTES must be a positive number (got "${process.env.LOCK_MINUTES}").`);
}

let externalOrigin = process.env.EXTERNAL_ORIGIN?.trim() || undefined;

if(externalOrigin)
{
    try
    {
        externalOrigin = normalizeExternalOrigin(externalOrigin);
    }
    catch(error)
    {
        fail((error as Error).message);
    }
}

const filePath = path.resolve(webDir, srmPath.replace(/^~(?=$|\/)/, process.env.HOME ?? "~"));
const store = new SaveStore(filePath, lockMinutes * 60 * 1000);
await store.refresh();

const server = createApp(store, { port, publicDir: path.join(webDir, "public"), externalOrigin });
setInterval(() => store.tick(), 10 * 1000).unref();

server.listen(port, "127.0.0.1", async () =>
{
    console.log(`AuthBoy web: http://localhost:${port}`);

    if(externalOrigin)
    {
        console.log(`External:    ${externalOrigin}`);
    }

    console.log(`Save file:   ${filePath}`);
    console.log(`Status:      ${store.state}${store.fileSize ? ` (${store.fileSize / 1024} KB)` : ""}`);

    if(store.state !== "missing" && ! await fileWritable(filePath))
    {
        console.log("Warning:     the file or its folder isn't writable; changes will fail.");
    }

    console.log(`Auto-lock:   after ${lockMinutes} min without activity`);
});

for(const signal of ["SIGINT", "SIGTERM"] as const)
{
    process.on(signal, () =>
    {
        store.lock();
        server.close();
        process.exit(0);
    });
}
