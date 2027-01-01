import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { ktxInstallDir } from './paths';
import { type BuildEnvironment, preflight } from './scratch';

const run = promisify(execFile);

export const KTX_VERSION = '4.4.2';
const PACKAGE = {
  url: `https://github.com/KhronosGroup/KTX-Software/releases/download/v${KTX_VERSION}/KTX-Software-${KTX_VERSION}-Darwin-arm64.pkg`,
  sha256: '500bd8f9d63358c3f3a0d83b724c8574436a72c37dc0e4bad90ec1ca38032c3c',
  bytes: 6_785_364,
};
const PKG_NAME = `KTX-Software-${KTX_VERSION}-Darwin-arm64`;

/** The downloaded package must be exactly the pinned one: same size and same SHA-256. */
export function verifyPackage(
  bytes: Uint8Array,
  pinned: { bytes: number; sha256: string } = PACKAGE,
): void {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== pinned.bytes || sha256 !== pinned.sha256) {
    throw new Error(`KTX-Software package does not match the pinned checksum (got ${sha256})`);
  }
}

async function installedVersion(bin: string): Promise<string | null> {
  try {
    await access(bin);
    return (await run(bin, ['--version'])).stdout.trim();
  } catch {
    return null;
  }
}

/**
 * Installs the Khronos KTX-Software tools into a repo-local prefix without touching the system:
 * the official, signed .pkg is checked against a pinned SHA-256, unpacked (not installed) and only
 * the `ktx` tools and their library are kept. macOS arm64 only; other machines set KTX_BIN.
 */
export async function installKtx(
  environment: BuildEnvironment,
  installDir = ktxInstallDir,
): Promise<string> {
  const bin = path.join(installDir, 'bin/ktx');
  const existing = await installedVersion(bin);
  if (existing?.includes(`v${KTX_VERSION}`)) return bin;

  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new Error(
      'assets:setup supports macOS arm64 only; install KTX-Software 4.4.2 and set KTX_BIN',
    );
  }
  await preflight(environment, { needsBlender: false });

  const work = path.join(environment.scratchDir, 'ktx-setup');
  await rm(work, { recursive: true, force: true });
  await mkdir(work);
  try {
    const response = await fetch(PACKAGE.url);
    if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    verifyPackage(bytes);
    const pkg = path.join(work, 'ktx.pkg');
    await writeFile(pkg, bytes);
    const expanded = path.join(work, 'expanded');
    await run('pkgutil', ['--expand-full', pkg, expanded]);

    await rm(installDir, { recursive: true, force: true });
    await mkdir(path.join(installDir, 'bin'), { recursive: true });
    const tools = path.join(expanded, `${PKG_NAME}-tools.pkg/Payload/usr/local/bin`);
    for (const name of await readdir(tools)) {
      if (name === 'ktx-uninstall') continue;
      await cp(path.join(tools, name), path.join(installDir, 'bin', name));
    }
    await cp(
      path.join(expanded, `${PKG_NAME}-library.pkg/Payload/usr/local/lib`),
      path.join(installDir, 'lib'),
      { recursive: true, verbatimSymlinks: true },
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }

  const version = await installedVersion(bin);
  if (!version?.includes(`v${KTX_VERSION}`)) {
    throw new Error(`installed ktx reports "${version}", expected v${KTX_VERSION}`);
  }
  return bin;
}
