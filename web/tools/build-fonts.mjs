// Optional asset regeneration, not part of starting or testing the web app.
// Requires an initialized Butano submodule and opentype.js (tested with 2.0.0).
// See ../public/fonts/README.md. No network access or package installation here.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceDir = path.resolve(process.argv[3] ?? path.join(webDir, "../butano/common"));
const library = process.argv[2] ? pathToFileURL(path.resolve(process.argv[2])).href : "opentype.js";
const opentype = await import(library);
const outputDir = path.join(webDir, "public/fonts");

function bitmap(bytes)
{
    assert.equal(bytes.toString("ascii", 0, 2), "BM");
    assert.equal(bytes.readUInt16LE(28), 4, "Expected the original 4bpp bitmap");
    assert.equal(bytes.readUInt32LE(30), 0, "Expected an uncompressed bitmap");
    const offset = bytes.readUInt32LE(10);
    const width = bytes.readInt32LE(18);
    const height = bytes.readInt32LE(22);
    const stride = Math.ceil(width / 8) * 4;
    assert.equal(width, 8);
    assert.ok(height >= 94 * 16);

    return (x, y) =>
    {
        const byte = bytes[offset + (height - 1 - y) * stride + Math.floor(x / 2)];
        return x % 2 ? byte & 15 : byte >> 4;
    };
}

const header = await fs.readFile(path.join(sourceDir, "include/common_variable_8x16_sprite_font.h"), "utf8");
const widths = [...header.matchAll(/^\s*(\d+),\s*\/\//gm)].map((match) => Number(match[1]));
assert.ok(widths.length >= 95);

for(const kind of ["fixed", "body"])
{
    const source = kind === "fixed" ? "common_fixed_8x16_font.bmp" : "common_variable_8x16_font.bmp";
    const pixel = bitmap(await fs.readFile(path.join(sourceDir, "graphics", source)));
    const fill = kind === "fixed" ? 1 : 14;
    const offset = kind === "fixed" ? 1 : 0;
    const glyphs = [new opentype.Glyph({ name: ".notdef", advanceWidth: 700, path: new opentype.Path() })];

    for(let code = 32; code <= 126; ++code)
    {
        const outline = new opentype.Path();

        // The first sprite is '!', not space. Ignore the baked-in shadow color.
        if(code > 32)
        {
            for(let y = 0; y < 16; ++y)
            {
                for(let x = 0; x < 8; ++x)
                {
                    if(pixel(x, (code - 33) * 16 + y) !== fill)
                    {
                        continue;
                    }

                    const start = x;

                    while(x + 1 < 8 && pixel(x + 1, (code - 33) * 16 + y) === fill)
                    {
                        ++x;
                    }

                    const left = (start - offset) * 100;
                    const right = (x + 1 - offset) * 100;
                    const bottom = (11 - y) * 100;
                    outline.moveTo(left, bottom);
                    outline.lineTo(left, bottom + 100);
                    outline.lineTo(right, bottom + 100);
                    outline.lineTo(right, bottom);
                    outline.close();
                }
            }
        }

        glyphs.push(new opentype.Glyph({
            name: `uni${code.toString(16).padStart(4, "0")}`,
            unicode: code,
            advanceWidth: (kind === "fixed" ? 7 : widths[code - 32]) * 100,
            path: outline,
        }));
    }

    const font = new opentype.Font({
        familyName: `AuthBoy ${kind === "fixed" ? "Mono" : "Body"}`,
        styleName: "Regular",
        unitsPerEm: 1000,
        ascender: 800,
        descender: -200,
        glyphs,
        copyright: "Original bitmap glyphs (c) 2020-2026 Gustavo Valiente. zlib License. " +
                   "Altered for web use: outline conversion and web metrics.",
    });
    await fs.mkdir(outputDir, { recursive: true });
    await fs.writeFile(path.join(outputDir, `authboy-${kind}.otf`), Buffer.from(font.toArrayBuffer()));
    console.log(`Generated authboy-${kind}.otf`);
}
