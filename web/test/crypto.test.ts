// The same official vectors as tests/vault_host_test.cpp, plus HChaCha20's own vector.

import { test } from "node:test";
import assert from "node:assert/strict";

import * as vault from "../server/crypto.ts";

const hex = (text: string) => Buffer.from(text.replace(/\s+/g, ""), "hex");

test("Argon2id: RFC 9106 section 5.3", async () =>
{
    const tag = await vault.argon2id(Buffer.alloc(32, 0x01), Buffer.alloc(16, 0x02), { blocks: 32, passes: 3 }, 32,
                                     { secret: Buffer.alloc(8, 0x03), associatedData: Buffer.alloc(12, 0x04), parallelism: 4 });
    assert.equal(tag.toString("hex"), "0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659");
});

test("HChaCha20: draft-irtf-cfrg-xchacha-03 section 2.2.1", () =>
{
    const key = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
    const nonce = hex("000000090000004a0000000031415927");
    assert.equal(vault.hchacha20(key, nonce).toString("hex"),
                 "82413b4227b27bfed30e42508a877d73a0f9e4d58a74a853c12ec41326d3ecdc");
});

test("XChaCha20-Poly1305: draft-irtf-cfrg-xchacha-03 appendix A.3.1", () =>
{
    const plaintext = Buffer.from("Ladies and Gentlemen of the class of '99: If I could offer you only one tip " +
                                  "for the future, sunscreen would be it.");
    const key = hex("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f");
    const nonce = hex("404142434445464748494a4b4c4d4e4f5051525354555657");
    const ad = hex("50515253c0c1c2c3c4c5c6c7");

    const { ciphertext, mac } = vault.seal(key, nonce, ad, plaintext);
    assert.equal(ciphertext.toString("hex"),
                 "bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb" +
                 "731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213b452" +
                 "2f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff9" +
                 "21f9664c97637da9768812f615c68b13b52e");
    assert.equal(mac.toString("hex"), "c0875924c1c7987947deafd8780acf49");

    assert.deepEqual(vault.open(key, nonce, ad, ciphertext, mac), plaintext);

    const tampered = Buffer.from(ciphertext);
    tampered[50] ^= 1;
    assert.equal(vault.open(key, nonce, ad, tampered, mac), null);
    assert.equal(vault.open(key, nonce, hex("50515253c0c1c2c3c4c5c6c8"), ciphertext, mac), null);
    const badMac = Buffer.from(mac);
    badMac[0] ^= 1;
    assert.equal(vault.open(key, nonce, ad, ciphertext, badMac), null);
});

test("password normalization (vault::normalize_pin)", () =>
{
    assert.equal(vault.normalizePassword("abc123")?.toString(), "ABC123");
    assert.equal(vault.normalizePassword("abc12"), null);
    assert.equal(vault.normalizePassword("ABCDEFGHIJKLMNOPQ"), null);
    assert.equal(vault.normalizePassword("ABCDEFGHIJKLMNOP")?.toString(), "ABCDEFGHIJKLMNOP");
    assert.equal(vault.normalizePassword("abc 12"), null);
    assert.equal(vault.normalizePassword("abc-12"), null);
    assert.equal(vault.normalizePassword("abcdé1"), null);
});

test("key derivation: case-insensitive, salt and password matter, bad params rejected", async () =>
{
    const params = { blocks: 8, passes: 1 };
    const salt = Buffer.alloc(16, 0x5A);
    const upper = await vault.deriveKey("HUNTER22", salt, params);
    const lower = await vault.deriveKey("hunter22", salt, params);
    const otherPassword = await vault.deriveKey("HUNTER23", salt, params);
    const otherSalt = await vault.deriveKey("HUNTER22", Buffer.alloc(16, 0xA5), params);

    assert.ok(upper && lower && otherPassword && otherSalt);
    assert.ok(vault.keysEqual(upper, lower));
    assert.ok(! vault.keysEqual(upper, otherPassword));
    assert.ok(! vault.keysEqual(upper, otherSalt));
    assert.equal(await vault.deriveKey("HUNTER22", salt, { blocks: 4, passes: 1 }), null);
    assert.equal(await vault.deriveKey("HUNTER22", salt, { blocks: 193, passes: 1 }), null);
});
