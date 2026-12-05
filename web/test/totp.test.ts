// The same vectors as tests/totp_host_test.cpp (RFC 4226, RFC 6238, RFC 4648).

import { test } from "node:test";
import assert from "node:assert/strict";

import { base32Decode, base32Encode, hotp, totp, parseSecret } from "../server/totp.ts";

const rfcKey = Buffer.from("12345678901234567890");

test("HOTP: RFC 4226 appendix D", () =>
{
    const expected = [755224, 287082, 359152, 969429, 338314, 254676, 287922, 162583, 399871, 520489];
    expected.forEach((code, counter) => assert.equal(hotp(rfcKey, BigInt(counter)), code));
});

test("TOTP: RFC 6238 appendix B (SHA-1, 8 digits)", () =>
{
    const vectors: [number, number][] = [
        [59, 94287082], [1111111109, 7081804], [1111111111, 14050471], [1234567890, 89005924],
        [2000000000, 69279037], [20000000000, 65353130],
    ];

    for(const [time, code] of vectors)
    {
        assert.equal(totp(rfcKey, time, 8), code, `t=${time}`);
    }

    assert.equal(totp(rfcKey, 59), 287082);    // 6 digits: the last 6 of the 8
});

test("Base32: RFC 4648 section 10", () =>
{
    const vectors: [string, string][] = [
        ["", ""], ["f", "MY"], ["fo", "MZXQ"], ["foo", "MZXW6"], ["foob", "MZXW6YQ"], ["fooba", "MZXW6YTB"],
        ["foobar", "MZXW6YTBOI"],
    ];

    for(const [plain, encoded] of vectors)
    {
        assert.equal(base32Encode(Buffer.from(plain)), encoded);
        assert.equal(base32Decode(encoded)?.toString(), plain);
        assert.equal(base32Decode(encoded.toLowerCase() + "======")?.toString(), plain);
    }

    assert.equal(base32Decode("MZXW-6YTB OI")?.toString(), "foobar");
    assert.equal(base32Decode("MZXW1"), null);
    assert.equal(base32Decode("A".repeat(72)), null);       // 45 bytes > 40
});

test("secret key checks match the console's messages", () =>
{
    assert.deepEqual(parseSecret("JBSW Y3DP EHPK 3PXP"), { secret: base32Decode("JBSWY3DPEHPK3PXP") });
    assert.deepEqual(parseSecret("jbswy3dpehpk3pxp"), { secret: base32Decode("JBSWY3DPEHPK3PXP") });
    assert.deepEqual(parseSecret("JBSWY3DP"), { error: "Too short: keys are usually 16+ chars" });
    assert.deepEqual(parseSecret("JBSWY3DPEHPK3PXPA"), { error: "Wrong length: a char is missing?" });
    assert.deepEqual(parseSecret("JBSWY3DPEHPK3PX1"), { error: "Invalid key: only A-Z and 2-7" });
    assert.deepEqual(parseSecret("A".repeat(65)), { error: "Too long: at most 64 characters" });
    assert.ok("secret" in parseSecret("A".repeat(64)));
});
