export interface BuiltFile {
  name: string;
  kind: 'entry' | 'runtime' | 'decoder' | 'other';
  gzipBytes: number;
}

export interface BudgetLimits {
  entryBytes: number;
  runtimeBytes: number;
  totalBytes: number;
}

const KB = 1024;

// Gzip sizes the production build must stay inside (measured numbers: docs/PERF.md). The entry and
// the total are the plan's; the runtime chunk is the measured size with a quarter of headroom.
export const BUDGET_LIMITS: BudgetLimits = {
  entryBytes: 450 * KB,
  runtimeBytes: 78 * KB,
  totalBytes: 2048 * KB,
};

const kb = (bytes: number) => `${(bytes / KB).toFixed(1)} KB`;

// One finding for each limit that is broken. A build with no entry or no runtime chunk is a
// finding too: the check must not pass because it found nothing to measure.
export function checkBudget(files: readonly BuiltFile[], limits: BudgetLimits): string[] {
  const findings: string[] = [];
  const entries = files.filter((f) => f.kind === 'entry');
  const runtimes = files.filter((f) => f.kind === 'runtime');
  if (entries.length === 0) findings.push('no entry chunk in the build, so its size is unchecked');
  if (runtimes.length === 0)
    findings.push('no runtime chunk in the build, so its size is unchecked');
  for (const file of entries)
    if (file.gzipBytes > limits.entryBytes)
      findings.push(
        `entry ${file.name} is ${kb(file.gzipBytes)} gzip, over ${kb(limits.entryBytes)}`,
      );
  for (const file of runtimes)
    if (file.gzipBytes > limits.runtimeBytes)
      findings.push(
        `runtime ${file.name} is ${kb(file.gzipBytes)} gzip, over ${kb(limits.runtimeBytes)}`,
      );
  const total = files.reduce((sum, f) => sum + f.gzipBytes, 0);
  if (total > limits.totalBytes)
    findings.push(`total ${kb(total)} gzip of app and decoders, over ${kb(limits.totalBytes)}`);
  return findings;
}
