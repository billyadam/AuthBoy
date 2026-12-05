// QR Code encoder (byte mode), ported from the console's third_party/qrcodegen (Project Nayuki,
// MIT license, see third_party/qrcodegen/LICENSE.md) with the same choices: the smallest version
// that fits, error correction raised while it still fits, and the mask with the lowest penalty.
// Runs in the browser (Show secret) and in the tests.

export type Ecc = 0 | 1 | 2 | 3;    // low, medium, quartile, high

const eccCodewordsPerBlock: number[][] = [
    [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
    [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
];

const numErrorCorrectionBlocks: number[][] = [
    [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
    [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
    [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
    [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
];

const penaltyN1 = 3, penaltyN2 = 3, penaltyN3 = 40, penaltyN4 = 10;

export function numRawDataModules(version: number): number
{
    let result = (16 * version + 128) * version + 64;

    if(version >= 2)
    {
        const numAlign = Math.floor(version / 7) + 2;
        result -= (25 * numAlign - 10) * numAlign - 55;

        if(version >= 7)
        {
            result -= 36;
        }
    }

    return result;
}

export function numDataCodewords(version: number, ecl: Ecc): number
{
    return Math.floor(numRawDataModules(version) / 8) -
           eccCodewordsPerBlock[ecl][version] * numErrorCorrectionBlocks[ecl][version];
}

function rsMultiply(x: number, y: number): number
{
    let z = 0;

    for(let i = 7; i >= 0; --i)
    {
        z = ((z << 1) ^ ((z >>> 7) * 0x11D)) & 0xFF;
        z ^= ((y >>> i) & 1) * x;
    }

    return z;
}

function rsDivisor(degree: number): number[]
{
    const result = new Array<number>(degree).fill(0);
    result[degree - 1] = 1;
    let root = 1;

    for(let i = 0; i < degree; ++i)
    {
        for(let j = 0; j < degree; ++j)
        {
            result[j] = rsMultiply(result[j], root);

            if(j + 1 < degree)
            {
                result[j] ^= result[j + 1];
            }
        }

        root = rsMultiply(root, 0x02);
    }

    return result;
}

export function rsRemainder(data: number[], degree: number): number[]
{
    const generator = rsDivisor(degree);
    const result = new Array<number>(degree).fill(0);

    for(const byte of data)
    {
        const factor = byte ^ result.shift()!;
        result.push(0);

        for(let j = 0; j < degree; ++j)
        {
            result[j] ^= rsMultiply(generator[j], factor);
        }
    }

    return result;
}

function addEccAndInterleave(data: number[], version: number, ecl: Ecc): number[]
{
    const numBlocks = numErrorCorrectionBlocks[ecl][version];
    const blockEccLen = eccCodewordsPerBlock[ecl][version];
    const rawCodewords = Math.floor(numRawDataModules(version) / 8);
    const numShortBlocks = numBlocks - rawCodewords % numBlocks;
    const shortBlockLen = Math.floor(rawCodewords / numBlocks);
    const blocks: number[][] = [];

    for(let i = 0, k = 0; i < numBlocks; ++i)
    {
        const dat = data.slice(k, k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1));
        k += dat.length;
        const ecc = rsRemainder(dat, blockEccLen);

        if(i < numShortBlocks)
        {
            dat.push(0);    // placeholder, skipped below
        }

        blocks.push(dat.concat(ecc));
    }

    const result: number[] = [];

    for(let i = 0; i < blocks[0].length; ++i)
    {
        blocks.forEach((block, j) =>
        {
            if(i !== shortBlockLen - blockEccLen || j >= numShortBlocks)
            {
                result.push(block[i]);
            }
        });
    }

    return result;
}

function alignmentPositions(version: number): number[]
{
    if(version === 1)
    {
        return [];
    }

    const numAlign = Math.floor(version / 7) + 2;
    const step = version === 32 ? 26 : Math.floor((version * 4 + numAlign * 2 + 1) / (numAlign * 2 - 2)) * 2;
    const result = [6];

    for(let pos = version * 4 + 10; result.length < numAlign; pos -= step)
    {
        result.splice(1, 0, pos);
    }

    return result;
}

export function formatBits(ecl: Ecc, mask: number): number
{
    const data = ([1, 0, 3, 2][ecl] << 3) | mask;
    let rem = data;

    for(let i = 0; i < 10; ++i)
    {
        rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    }

    return ((data << 10) | rem) ^ 0x5412;
}

export class QrCode
{
    readonly version: number;
    readonly size: number;
    readonly ecl: Ecc;
    readonly mask: number;
    private readonly modules: boolean[][];
    private readonly isFunction: boolean[][];

    constructor(version: number, ecl: Ecc, codewords: number[], mask: number)
    {
        this.version = version;
        this.size = version * 4 + 17;
        this.ecl = ecl;
        this.modules = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));
        this.isFunction = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));

        this.drawFunctionPatterns();
        this.drawCodewords(addEccAndInterleave(codewords, version, ecl));

        if(mask < 0)
        {
            let minPenalty = Infinity;

            for(let i = 0; i < 8; ++i)
            {
                this.applyMask(i);
                this.drawFormatBits(i);
                const penalty = this.penaltyScore();

                if(penalty < minPenalty)
                {
                    mask = i;
                    minPenalty = penalty;
                }

                this.applyMask(i);
            }
        }

        this.mask = mask;
        this.applyMask(mask);
        this.drawFormatBits(mask);
    }

    // True for a dark module; false outside the code.
    module(x: number, y: number): boolean
    {
        return x >= 0 && x < this.size && y >= 0 && y < this.size && this.modules[y][x];
    }

    private setFunction(x: number, y: number, dark: boolean): void
    {
        this.modules[y][x] = dark;
        this.isFunction[y][x] = true;
    }

    private drawFunctionPatterns(): void
    {
        const size = this.size;

        for(let i = 0; i < size; ++i)
        {
            this.setFunction(6, i, i % 2 === 0);
            this.setFunction(i, 6, i % 2 === 0);
        }

        for(const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]])
        {
            for(let dy = -4; dy <= 4; ++dy)
            {
                for(let dx = -4; dx <= 4; ++dx)
                {
                    const dist = Math.max(Math.abs(dx), Math.abs(dy));
                    const x = cx + dx, y = cy + dy;

                    if(x >= 0 && x < size && y >= 0 && y < size)
                    {
                        this.setFunction(x, y, dist !== 2 && dist !== 4);
                    }
                }
            }
        }

        const positions = alignmentPositions(this.version);
        const last = positions.length - 1;

        positions.forEach((px, i) => positions.forEach((py, j) =>
        {
            if((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0))
            {
                return;
            }

            for(let dy = -2; dy <= 2; ++dy)
            {
                for(let dx = -2; dx <= 2; ++dx)
                {
                    this.setFunction(px + dx, py + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
                }
            }
        }));

        this.drawFormatBits(0);     // reserves the area; drawn again with the real mask

        if(this.version >= 7)
        {
            let rem = this.version;

            for(let i = 0; i < 12; ++i)
            {
                rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
            }

            let bits = (this.version << 12) | rem;

            for(let i = 0; i < 6; ++i)
            {
                for(let j = 0; j < 3; ++j)
                {
                    const k = size - 11 + j;
                    this.setFunction(k, i, (bits & 1) !== 0);
                    this.setFunction(i, k, (bits & 1) !== 0);
                    bits >>>= 1;
                }
            }
        }
    }

    private drawFormatBits(mask: number): void
    {
        const bits = formatBits(this.ecl, mask);
        const bit = (i: number) => ((bits >>> i) & 1) !== 0;
        const size = this.size;

        for(let i = 0; i <= 5; ++i)
        {
            this.setFunction(8, i, bit(i));
        }

        this.setFunction(8, 7, bit(6));
        this.setFunction(8, 8, bit(7));
        this.setFunction(7, 8, bit(8));

        for(let i = 9; i < 15; ++i)
        {
            this.setFunction(14 - i, 8, bit(i));
        }

        for(let i = 0; i < 8; ++i)
        {
            this.setFunction(size - 1 - i, 8, bit(i));
        }

        for(let i = 8; i < 15; ++i)
        {
            this.setFunction(8, size - 15 + i, bit(i));
        }

        this.setFunction(8, size - 8, true);
    }

    private drawCodewords(data: number[]): void
    {
        const size = this.size;
        let i = 0;

        for(let right = size - 1; right >= 1; right -= 2)
        {
            if(right === 6)
            {
                right = 5;
            }

            for(let vert = 0; vert < size; ++vert)
            {
                for(let j = 0; j < 2; ++j)
                {
                    const x = right - j;
                    const upward = ((right + 1) & 2) === 0;
                    const y = upward ? size - 1 - vert : vert;

                    if(! this.isFunction[y][x] && i < data.length * 8)
                    {
                        this.modules[y][x] = ((data[i >>> 3] >>> (7 - (i & 7))) & 1) !== 0;
                        ++i;
                    }
                }
            }
        }
    }

    private applyMask(mask: number): void
    {
        for(let y = 0; y < this.size; ++y)
        {
            for(let x = 0; x < this.size; ++x)
            {
                if(this.isFunction[y][x])
                {
                    continue;
                }

                let invert: boolean;

                switch(mask)
                {
                case 0: invert = (x + y) % 2 === 0; break;
                case 1: invert = y % 2 === 0; break;
                case 2: invert = x % 3 === 0; break;
                case 3: invert = (x + y) % 3 === 0; break;
                case 4: invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
                case 5: invert = x * y % 2 + x * y % 3 === 0; break;
                case 6: invert = (x * y % 2 + x * y % 3) % 2 === 0; break;
                default: invert = ((x + y) % 2 + x * y % 3) % 2 === 0; break;
                }

                this.modules[y][x] = this.modules[y][x] !== invert;
            }
        }
    }

    private penaltyScore(): number
    {
        const size = this.size;
        let result = 0;

        const addHistory = (run: number, history: number[]) =>
        {
            if(history[0] === 0)
            {
                run += size;
            }

            history.pop();
            history.unshift(run);
        };

        const countPatterns = (history: number[]) =>
        {
            const n = history[1];
            const core = n > 0 && history[2] === n && history[3] === n * 3 && history[4] === n && history[5] === n;
            return (core && history[0] >= n * 4 && history[6] >= n ? 1 : 0) +
                   (core && history[6] >= n * 4 && history[0] >= n ? 1 : 0);
        };

        const terminate = (color: boolean, run: number, history: number[]) =>
        {
            if(color)
            {
                addHistory(run, history);
                run = 0;
            }

            addHistory(run + size, history);
            return countPatterns(history);
        };

        for(const vertical of [false, true])
        {
            for(let a = 0; a < size; ++a)
            {
                let color = false;
                let run = 0;
                const history = [0, 0, 0, 0, 0, 0, 0];

                for(let b = 0; b < size; ++b)
                {
                    const dark = vertical ? this.modules[b][a] : this.modules[a][b];

                    if(dark === color)
                    {
                        ++run;

                        if(run === 5)
                        {
                            result += penaltyN1;
                        }
                        else if(run > 5)
                        {
                            ++result;
                        }
                    }
                    else
                    {
                        addHistory(run, history);

                        if(! color)
                        {
                            result += countPatterns(history) * penaltyN3;
                        }

                        color = dark;
                        run = 1;
                    }
                }

                result += terminate(color, run, history) * penaltyN3;
            }
        }

        for(let y = 0; y < size - 1; ++y)
        {
            for(let x = 0; x < size - 1; ++x)
            {
                const color = this.modules[y][x];

                if(color === this.modules[y][x + 1] && color === this.modules[y + 1][x] && color === this.modules[y + 1][x + 1])
                {
                    result += penaltyN2;
                }
            }
        }

        let dark = 0;
        this.modules.forEach((row) => row.forEach((module) => dark += module ? 1 : 0));
        const total = size * size;
        const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
        return result + k * penaltyN4;
    }
}

// The data codewords (mode, count, data, terminator, padding) for bytes at a version.
export function dataCodewords(data: Uint8Array, version: number, ecl: Ecc): number[]
{
    const bits: number[] = [];
    const append = (value: number, count: number) =>
    {
        for(let i = count - 1; i >= 0; --i)
        {
            bits.push((value >>> i) & 1);
        }
    };

    append(0x4, 4);
    append(data.length, version <= 9 ? 8 : 16);
    data.forEach((byte) => append(byte, 8));

    const capacity = numDataCodewords(version, ecl) * 8;
    append(0, Math.min(4, capacity - bits.length));
    append(0, (8 - bits.length % 8) % 8);

    for(let pad = 0xEC; bits.length < capacity; pad ^= 0xEC ^ 0x11)
    {
        append(pad, 8);
    }

    const codewords: number[] = [];

    for(let i = 0; i < bits.length; i += 8)
    {
        codewords.push(bits.slice(i, i + 8).reduce((value, bit) => (value << 1) | bit, 0));
    }

    return codewords;
}

// Encodes bytes in the smallest version from minVersion to maxVersion, at error correction
// level ecl or higher. null if it doesn't fit. mask -1 picks the best mask.
export function encodeBinary(data: Uint8Array, ecl: Ecc = 0, minVersion = 1, maxVersion = 40, mask = -1,
                             boostEcl = true): QrCode | null
{
    for(let version = minVersion; version <= maxVersion; ++version)
    {
        const usedBits = 4 + (version <= 9 ? 8 : 16) + data.length * 8;

        if(data.length > (version <= 9 ? 255 : 65535) || usedBits > numDataCodewords(version, ecl) * 8)
        {
            continue;
        }

        for(let higher = 1; higher <= 3; ++higher)
        {
            if(boostEcl && higher > ecl && usedBits <= numDataCodewords(version, higher as Ecc) * 8)
            {
                ecl = higher as Ecc;
            }
        }

        return new QrCode(version, ecl, dataCodewords(data, version, ecl), mask);
    }

    return null;
}

export function encodeText(text: string, ecl: Ecc = 0, minVersion = 1, maxVersion = 40): QrCode | null
{
    return encodeBinary(new TextEncoder().encode(text), ecl, minVersion, maxVersion);
}
