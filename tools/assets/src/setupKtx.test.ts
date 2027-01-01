import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installKtx, verifyPackage } from './setupKtx';

const bytesOf = (text: string) => new TextEncoder().encode(text);
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

describe('verifyPackage', () => {
  const genuine = bytesOf('a package');
  const pinned = { bytes: genuine.length, sha256: sha256(genuine) };

  it('accepts the pinned package', () => {
    expect(() => verifyPackage(genuine, pinned)).not.toThrow();
  });

  it('refuses a package of the pinned size with another hash, and reports the hash it got', () => {
    const forged = bytesOf('a_package');
    expect(forged.length).toBe(genuine.length);
    expect(() => verifyPackage(forged, pinned)).toThrow(
      `KTX-Software package does not match the pinned checksum (got ${sha256(forged)})`,
    );
  });

  it('refuses a package of another size, even one with the pinned hash', () => {
    expect(() => verifyPackage(genuine, { ...pinned, bytes: genuine.length + 1 })).toThrow(
      'does not match the pinned checksum',
    );
  });

  it('checks against the real pinned package when no pin is given', () => {
    expect(() => verifyPackage(genuine)).toThrow('does not match the pinned checksum');
  });
});

describe('installKtx', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'sw-ktx-setup-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('returns an installed ktx of the pinned version without downloading anything', async () => {
    const bin = path.join(dir, 'bin/ktx');
    await mkdir(path.dirname(bin), { recursive: true });
    await writeFile(bin, '#!/bin/sh\necho "ktx version: v4.4.2"\n');
    await chmod(bin, 0o755);
    const download = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network here'));

    const environment = { blenderBin: '', scratchDir: dir, minFreeBytes: 0 };
    await expect(installKtx(environment, dir)).resolves.toBe(bin);
    expect(download).not.toHaveBeenCalled();
  });

  // installKtx stops on any other platform before it downloads, so this runs where it can be installed
  it.skipIf(process.platform !== 'darwin' || process.arch !== 'arm64')(
    'refuses a download that is not the pinned package before it unpacks or installs anything',
    async () => {
      const installDir = path.join(dir, 'install');
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(bytesOf('not the package')));

      const environment = { blenderBin: '', scratchDir: dir, minFreeBytes: 0 };
      await expect(installKtx(environment, installDir)).rejects.toThrow(
        `does not match the pinned checksum (got ${sha256(bytesOf('not the package'))})`,
      );
      expect(existsSync(installDir)).toBe(false);
      expect(existsSync(path.join(dir, 'ktx-setup'))).toBe(false);
    },
  );
});
