import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// Optional developer tools, installed outside the app. See ../README.md.
const reviewRequire = createRequire(process.env.AUTHBOY_REVIEW_TOOLS
    ? path.resolve(process.env.AUTHBOY_REVIEW_TOOLS, 'package.json') : import.meta.url);
const { chromium } = reviewRequire('playwright');
const { default: AxeBuilder } = reviewRequire('@axe-core/playwright');
const jsQR = reviewRequire('jsqr');
import { createApp } from '../server/app.ts';
import { SaveStore } from '../server/store.ts';
import { makeSave, account, password } from '../test/helpers.ts';
import { loadSave } from '../server/save_format.ts';

const root = process.argv[2] ? path.resolve(process.argv[2]) : await fs.mkdtemp(path.join(os.tmpdir(), 'authboy-theme-review-'));
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
await fs.mkdir(`${root}/shots`, {recursive:true});
const labels = ['GitHub', 'Google', 'Amazon Web Svcs', 'Bitwarden', 'Cloudflare', 'Personal Mail'];
const fixture = await makeSave(labels.map((label, index) => account(label, index + 1)), {customOrder:true});
const savePath = `${root}/visual-test.srm`;
await fs.writeFile(savePath, Buffer.concat([fixture.sram, Buffer.alloc(96 * 1024, 0xA5)]));
const store = new SaveStore(savePath, 60 * 60 * 1000);
await store.refresh();
const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
        const {port} = probe.address();
        probe.close(() => resolve(port));
    });
});
const server = createApp(store, {port, publicDir});
await new Promise((resolve, reject) => { server.on('error', reject); server.listen(port, '127.0.0.1', resolve); });
const browser = await chromium.launch({headless:true});
const context = await browser.newContext({viewport:{width:1000,height:850}, reducedMotion:'reduce'});
const page = await context.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', message => {
    // A background account poll racing an explicit lock may correctly receive 401.
    if(message.type() === 'error' && !message.text().includes('status of 401 (Unauthorized)')) errors.push(message.text());
});
const themes = [['Field Guide','field-guide'],['Classic Original','classic'],['Net Link','net-link'],['Pocket LCD','pocket-lcd'],['Phosphor','phosphor']];
const results = [];

async function checkOverflow() {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'page horizontal overflow');
    const issues = await page.locator('.row').evaluateAll(rows => rows.flatMap(row => {
        const box = row.getBoundingClientRect();
        return Array.from(row.querySelectorAll('button')).filter(button => !button.hidden && !button.disabled).flatMap(button => {
            const rect = button.getBoundingClientRect();
            return rect.right > box.right + 1 || rect.left < box.left - 1 ? [button.getAttribute('aria-label')] : [];
        });
    }));
    assert.deepEqual(issues, [], 'buttons overflow their account row');
}

async function accessibility(screen) {
    const report = await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21aa']).analyze();
    return report.violations.map(item => ({id:item.id, impact:item.impact, screen,
        nodes:item.nodes.map(node => ({target:node.target, summary:node.failureSummary}))}));
}

try {
    await page.goto(`http://localhost:${port}`);
    await page.locator('#unlock-password').fill(password);
    await page.locator('#unlock-button').click();
    await page.locator('#account-list .row').first().waitFor();
    for(const [name,id] of themes) {
        const violations = [];
        await page.setViewportSize({width:1000,height:850});
        await page.locator('#theme-select').selectOption({label:name});
        await page.waitForFunction(id => document.documentElement.dataset.theme === id && !document.querySelector('#theme-select').disabled, id);
        await page.evaluate(() => document.fonts.ready);
        assert.equal(await page.locator('#favicon').getAttribute('href'), id === 'field-guide' ? '/favicon.svg' : `/favicon-${id}.svg`);
        await page.locator('#footer-status').filter({hasText:'Saved to file'}).waitFor();
        await page.mouse.move(950,800);
        await checkOverflow();
        const saved = loadSave(await fs.readFile(savePath));
        assert.equal(saved.kind, 'encrypted');
        assert.equal(saved.info.theme, ['field-guide','classic','net-link','pocket-lcd','phosphor'].indexOf(id));
        await page.screenshot({path:`${root}/shots/${id}-desktop.png`, fullPage:true});
        violations.push(...await accessibility('list'));

        // Check the theme's keyboard selection treatment, not just its default colors.
        await page.locator('.row-code').first().focus();
        await page.screenshot({path:`${root}/shots/${id}-focus.png`,fullPage:true});
        violations.push(...await accessibility('keyboard-focus'));

        await page.locator('#add-button').click();
        await page.locator('#form-dialog').waitFor({state:'visible'});
        await page.screenshot({path:`${root}/shots/${id}-add.png`});
        violations.push(...await accessibility('add'));
        await page.locator('#form-cancel').click();

        await page.emulateMedia({forcedColors:'active',reducedMotion:'reduce'});
        await checkOverflow();
        assert.equal(await page.locator('.button.primary').first().evaluate(element => getComputedStyle(element).clipPath), 'none');
        await page.screenshot({path:`${root}/shots/${id}-forced-colors.png`,fullPage:true});
        await page.emulateMedia({forcedColors:'none',reducedMotion:'reduce'});

        await page.locator('.menu.icon-button').first().click();
        await page.locator('#menu-dialog').waitFor({state:'visible'});
        await page.screenshot({path:`${root}/shots/${id}-menu.png`});
        violations.push(...await accessibility('menu'));
        await page.locator('#menu-dialog button[value="delete"]').focus();
        violations.push(...await accessibility('danger-focus'));
        await page.locator('#menu-dialog button[value="show-secret"]').click();
        await page.locator('#input-password').fill(password);
        await page.locator('#form-submit').click();
        await page.locator('#secret-qr svg').waitFor();
        await page.screenshot({path:`${root}/shots/${id}-secret.png`});
        violations.push(...await accessibility('secret'));
        const qrColors = await page.locator('#secret-qr').evaluate(element => ({
            dark:getComputedStyle(element.querySelector('.qr-modules')).fill,
            light:getComputedStyle(element.querySelector('.qr-background')).fill
        }));
        const pixels = await page.locator('#secret-qr svg').evaluate(async element => {
            const svg = element.cloneNode(true);
            for(const selector of ['.qr-background','.qr-modules']) svg.querySelector(selector).setAttribute('fill', getComputedStyle(element.querySelector(selector)).fill);
            const image = new Image();
            image.src = 'data:image/svg+xml;base64,' + btoa(new XMLSerializer().serializeToString(svg));
            await image.decode();
            const canvas = document.createElement('canvas'); canvas.width = canvas.height = 400;
            const ctx = canvas.getContext('2d'); ctx.imageSmoothingEnabled = false;
            ctx.drawImage(image,0,0,400,400);
            return Array.from(ctx.getImageData(0,0,400,400).data);
        });
        assert.equal(jsQR(Uint8ClampedArray.from(pixels),400,400)?.data.startsWith('otpauth://totp/GitHub?secret='), true, `${name} QR decodes`);
        await page.locator('#secret-dialog button').click();

        for(const width of [375,320]) {
            await page.setViewportSize({width,height:850});
            await checkOverflow();
            await page.mouse.move(0,849);
            await page.screenshot({path:`${root}/shots/${id}-mobile-${width}.png`,fullPage:true});
        }
        await page.locator('#add-button').click();
        await page.locator('#form-dialog').waitFor({state:'visible'});
        await page.screenshot({path:`${root}/shots/${id}-mobile-add.png`});
        violations.push(...await accessibility('mobile-add'));
        await page.locator('#form-cancel').click();
        await page.locator('#lock-button').click();
        await page.locator('#screen-unlock').waitFor({state:'visible'});
        await page.reload();
        await page.waitForFunction(id => document.documentElement.dataset.theme === id, id);
        await page.screenshot({path:`${root}/shots/${id}-mobile-unlock.png`});
        violations.push(...await accessibility('mobile-unlock'));
        await page.setViewportSize({width:1000,height:850});
        await page.screenshot({path:`${root}/shots/${id}-unlock.png`});
        await page.locator('#unlock-password').fill(password);
        await page.locator('#unlock-button').click();
        await page.locator('#screen-list').waitFor({state:'visible'});
        // The themed countdown remains readable and stops pulsing with reduced motion.
        await page.route('**/api/accounts', async route => {
            const response = await route.fetch();
            const json = await response.json();
            if(json.accounts) json.accounts.now = Math.floor(Date.now()/30000)*30+27;
            await route.fulfill({response,json});
        });
        await page.reload();
        await page.locator('.time-label.low').waitFor();
        assert.equal(await page.locator('#time-label').evaluate(element => getComputedStyle(element).animationName), 'none');
        await page.screenshot({path:`${root}/shots/${id}-low-time.png`,fullPage:true});
        violations.push(...await accessibility('low-time'));
        await page.unroute('**/api/accounts');
        await page.reload();
        await page.locator('#screen-list').waitFor({state:'visible'});
        results.push({name,id,qrColors,violations});
        console.log(`${name}: desktop/mobile/dialogs/reload/save verified; ${violations.length} accessibility issues`);
    }
    await fs.writeFile(`${root}/results.json`, JSON.stringify({results,errors},null,2));
    assert.deepEqual(errors, [], 'browser errors');
    assert.equal(results.every(result => result.violations.length === 0), true, 'accessibility violations');
    console.log(`Screenshots and results: ${root}`);
} finally {
    await browser.close();
    store.lock();
    await new Promise(resolve => server.close(resolve));
}
