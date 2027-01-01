import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { encodeKtx2, ktxArguments, ktxBinary } from './ktx';
import { type RgbaImage, decodePng } from './maps';
import { ktxInstallDir } from './paths';

// The real tool is not installed in CI (`ktx.local.test.ts` runs where it is). This script records
// what it was given and writes a file where the output belongs, or fails like the tool does.
const FAKE_KTX = `#!/bin/sh
printf '%s\\n' "$@" > "$FAKE_KTX_DIR/args"
if [ -n "$FAKE_KTX_FAIL" ]; then
  [ "$FAKE_KTX_FAIL" = "silent" ] || echo "ktx: $FAKE_KTX_FAIL" >&2
  exit 2
fi
input=""
output=""
for argument in "$@"; do input="$output"; output="$argument"; done
cp "$input" "$FAKE_KTX_DIR/input.png"
printf 'fake-ktx2' > "$output"
`;

// One pixel is transparent and one half transparent: the alpha of a map is kept.
const IMAGE: RgbaImage = {
  width: 2,
  height: 2,
  data: new Uint8Array([10, 20, 30, 255, 40, 50, 60, 128, 70, 80, 90, 0, 1, 2, 3, 4]),
};

let root = '';
let recorded = '';
let workDir = '';
const originalKtxBin = process.env.KTX_BIN;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'sw-ktx-'));
  await writeFile(path.join(root, 'ktx'), FAKE_KTX);
  await chmod(path.join(root, 'ktx'), 0o755);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  recorded = await mkdtemp(path.join(root, 'recorded-'));
  workDir = await mkdtemp(path.join(root, 'work-'));
  process.env.KTX_BIN = path.join(root, 'ktx');
  process.env.FAKE_KTX_DIR = recorded;
  delete process.env.FAKE_KTX_FAIL;
});

afterEach(() => {
  if (originalKtxBin === undefined) delete process.env.KTX_BIN;
  else process.env.KTX_BIN = originalKtxBin;
  delete process.env.FAKE_KTX_DIR;
  delete process.env.FAKE_KTX_FAIL;
});

describe('ktxBinary', () => {
  it('is the installed tool unless KTX_BIN names another', () => {
    delete process.env.KTX_BIN;
    expect(ktxBinary()).toBe(path.join(ktxInstallDir, 'bin/ktx'));

    process.env.KTX_BIN = '/somewhere/else/ktx';
    expect(ktxBinary()).toBe('/somewhere/else/ktx');
  });
});

describe('ktxArguments', () => {
  it.each([
    ['baseColor', 'R8G8B8A8_SRGB', 'srgb', 'basis-lz'],
    ['normal', 'R8G8B8A8_UNORM', 'linear', 'uastc'],
    ['orm', 'R8G8B8A8_UNORM', 'linear', 'basis-lz'],
    ['tintMask', 'R8G8B8A8_UNORM', 'linear', 'basis-lz'],
  ] as const)('%s: %s, transfer function %s, %s', (slot, format, transfer, codec) => {
    const args = ktxArguments(slot, 'in.png', 'out.ktx2');
    const after = (flag: string) => args[args.indexOf(flag) + 1];

    expect(args[0]).toBe('create');
    expect(after('--format')).toBe(format);
    expect(after('--assign-tf')).toBe(transfer);
    expect(after('--encode')).toBe(codec);
    expect(args).toContain('--testrun');
    expect(args).toContain('--generate-mipmap');
    expect(args.includes('--normalize')).toBe(slot === 'normal');
    expect(args).not.toContain('--normal-mode');
    expect(args.slice(-2)).toEqual(['in.png', 'out.ktx2']);
  });
});

describe('encodeKtx2', () => {
  it('hands the tool the image as an RGBA PNG in a folder of its own below the work folder, with the arguments of the slot, and returns the file the tool wrote', async () => {
    const bytes = await encodeKtx2(IMAGE, 'normal', workDir);

    expect(Buffer.from(bytes).toString()).toBe('fake-ktx2');
    const args = (await readFile(path.join(recorded, 'args'), 'utf8')).split('\n').slice(0, -1);
    const [input, output] = args.slice(-2);
    expect(args).toEqual(ktxArguments('normal', input, output));
    expect(path.relative(workDir, input).split(path.sep)[0]).toMatch(/^ktx-/);
    expect(path.dirname(output)).toBe(path.dirname(input));
    const given = decodePng(new Uint8Array(await readFile(path.join(recorded, 'input.png'))));
    expect({ ...given, data: new Uint8Array(given.data) }).toEqual(IMAGE);
  });

  it('removes its folder again', async () => {
    await encodeKtx2(IMAGE, 'orm', workDir);

    expect(await readdir(workDir)).toEqual([]);
  });

  it('names the slot and the setup step, keeps what the tool said, and removes its folder when the tool fails', async () => {
    process.env.FAKE_KTX_FAIL = 'no such codec';

    const error = (await encodeKtx2(IMAGE, 'baseColor', workDir).catch((e: unknown) => e)) as Error;

    expect(error.message).toMatch(
      /^ktx failed for a baseColor texture \(run "npm run assets:setup" first\): ktx: no such codec/,
    );
    expect(error.cause).toMatchObject({ code: 2 });
    expect(await readdir(workDir)).toEqual([]);
  });

  it('describes the failure itself when the tool said nothing', async () => {
    process.env.FAKE_KTX_FAIL = 'silent';

    const error = (await encodeKtx2(IMAGE, 'tintMask', workDir).catch((e: unknown) => e)) as Error;

    expect(error.message).toMatch(/^ktx failed for a tintMask texture .*: .*Command failed/);
  });

  it('raises the error of the system when the tool is not there', async () => {
    process.env.KTX_BIN = path.join(root, 'missing');

    const error = (await encodeKtx2(IMAGE, 'orm', workDir).catch((e: unknown) => e)) as Error;

    expect(error.message).toMatch(/^ktx failed for a orm texture .*: .*ENOENT/);
    expect(error.cause).toMatchObject({ code: 'ENOENT' });
  });
});
