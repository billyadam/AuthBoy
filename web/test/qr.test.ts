// QR Code encoder: published values for its parts, and the structure of whole codes.

import { test } from "node:test";
import assert from "node:assert/strict";

import { encodeText, formatBits, numDataCodewords, rsRemainder, type Ecc } from "../public/qr.ts";

test("Reed-Solomon: the HELLO WORLD 1-M example (thonky.com QR tutorial)", () =>
{
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    assert.deepEqual(rsRemainder(data, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
});

test("format information strings (ISO/IEC 18004 table C.1)", () =>
{
    assert.equal(formatBits(0, 0), 0b111011111000100);  // L, mask 0
    assert.equal(formatBits(1, 0), 0b101010000010010);  // M, mask 0
    assert.equal(formatBits(2, 0), 0b011010101011111);  // Q, mask 0
    assert.equal(formatBits(3, 0), 0b001011010001001);  // H, mask 0
    assert.equal(formatBits(0, 4), 0b110011000101111);  // L, mask 4
});

test("capacity: the longest otpauth link (133 bytes) fits version 7 at level L", () =>
{
    assert.equal(numDataCodewords(1, 0), 19);
    assert.equal(numDataCodewords(7, 0) - 2, 154);      // otp_export.h: "Version 7 holds 154 bytes"
    const longest = "otpauth://totp/" + "%20".repeat(16) + "?secret=" + "A".repeat(64);
    assert.equal(longest.length, 135);
    const qr = encodeText(longest, 0, 1, 7);
    assert.ok(qr);
    assert.equal(qr.version, 7);
    assert.equal(qr.size, 45);
});

function readFormat(qr: NonNullable<ReturnType<typeof encodeText>>): [number, number]
{
    const bit = (x: number, y: number) => qr.module(x, y) ? 1 : 0;
    let first = 0;
    let second = 0;

    // Bit i of each copy, as drawn by drawFormatBits.
    const firstPositions: [number, number][] = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8],
                                                [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
    firstPositions.forEach(([x, y], i) => first |= bit(x, y) << i);

    for(let i = 0; i < 8; ++i)
    {
        second |= bit(qr.size - 1 - i, 8) << i;
    }

    for(let i = 8; i < 15; ++i)
    {
        second |= bit(8, qr.size - 15 + i) << i;
    }

    return [first, second];
}

test("whole codes: finders, timing, format and version information", () =>
{
    const texts = ["otpauth://totp/GitHub?secret=JBSWY3DPEHPK3PXP", "https://github.com/billyadam/AuthBoy", "a"];

    for(const text of texts)
    {
        const qr = encodeText(text, 0, 1, 10)!;
        const size = qr.size;

        // Finder patterns: 7x7 dark ring, light ring, 3x3 dark core; light separators.
        for(const [left, top] of [[0, 0], [size - 7, 0], [0, size - 7]])
        {
            for(let dy = 0; dy < 7; ++dy)
            {
                for(let dx = 0; dx < 7; ++dx)
                {
                    const ring = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
                    assert.equal(qr.module(left + dx, top + dy), ring !== 2, `${text}: finder ${left},${top}`);
                }
            }
        }

        for(let i = 0; i < 8; ++i)
        {
            assert.equal(qr.module(7, i), false);
            assert.equal(qr.module(i, 7), false);
            assert.equal(qr.module(size - 8, i), false);
            assert.equal(qr.module(7, size - 1 - i), false);
        }

        for(let i = 8; i < size - 8; ++i)
        {
            assert.equal(qr.module(6, i), i % 2 === 0, "vertical timing");
            assert.equal(qr.module(i, 6), i % 2 === 0, "horizontal timing");
        }

        assert.equal(qr.module(8, size - 8), true, "dark module");

        const [first, second] = readFormat(qr);
        assert.equal(first, formatBits(qr.ecl, qr.mask));
        assert.equal(second, formatBits(qr.ecl, qr.mask));

        // The smallest version that fits, error correction raised while it still fits.
        const bytes = new TextEncoder().encode(text).length;
        assert.ok(bytes + 2 <= numDataCodewords(qr.version, qr.ecl));

        if(qr.ecl < 3)
        {
            assert.ok(bytes + 2 > numDataCodewords(qr.version, (qr.ecl + 1) as Ecc));
        }

        if(qr.version > 1)
        {
            assert.ok(bytes + 2 > numDataCodewords(qr.version - 1, 0));
        }
    }
});

test("version 7+: version information blocks", () =>
{
    const qr = encodeText("x".repeat(140), 0, 1, 10)!;
    assert.equal(qr.version, 7);
    let topRight = 0;
    let bottomLeft = 0;
    let bit = 0;

    for(let i = 0; i < 6; ++i)
    {
        for(let j = 0; j < 3; ++j, ++bit)
        {
            topRight |= (qr.module(qr.size - 11 + j, i) ? 1 : 0) << bit;
            bottomLeft |= (qr.module(i, qr.size - 11 + j) ? 1 : 0) << bit;
        }
    }

    assert.equal(topRight, 0x07C94);    // ISO/IEC 18004 table D.1, version 7
    assert.equal(bottomLeft, 0x07C94);
});

test("too long for the allowed versions", () =>
{
    assert.equal(encodeText("x".repeat(300), 0, 1, 7), null);
});
