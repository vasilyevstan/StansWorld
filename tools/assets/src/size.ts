import type { Manifest } from './manifest';

/** Plan §10: one runtime file at most 6 MB, all runtime assets in the repository at most 80 MB. */
export const SIZE_LIMITS = { file: 6 * 1024 * 1024, total: 80 * 1024 * 1024 } as const;

const megabytes = (bytes: number) => (bytes / (1024 * 1024)).toFixed(2);

/** G1 (size): a single file over its limit, or the whole folder over the repository limit. */
export function checkSizes(
  manifest: Manifest,
  limits: { file: number; total: number } = SIZE_LIMITS,
): string[] {
  const findings: string[] = [];
  let total = 0;
  for (const [file, entry] of Object.entries(manifest.files)) {
    total += entry.bytes;
    if (entry.bytes > limits.file) {
      findings.push(
        `${file} is ${megabytes(entry.bytes)} MB, over the ${megabytes(limits.file)} MB single-file limit`,
      );
    }
  }
  if (total > limits.total) {
    findings.push(
      `runtime assets total ${megabytes(total)} MB, over the ${megabytes(limits.total)} MB repository limit`,
    );
  }
  return findings;
}

/** G1 (duplicates): one source image encoded twice for the same slot is a duplicated atlas. */
export function checkDuplicateAtlases(manifest: Manifest): string[] {
  const first = new Map<string, string>();
  const findings: string[] = [];
  for (const file of Object.keys(manifest.textures).sort()) {
    const { slot, sourceSha256 } = manifest.textures[file];
    const key = `${slot}:${sourceSha256}`;
    const original = first.get(key);
    if (original) findings.push(`${file} duplicates ${original} (the same ${slot} source image)`);
    else first.set(key, file);
  }
  return findings;
}
