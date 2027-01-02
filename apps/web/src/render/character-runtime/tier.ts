const MIB = 1024 * 1024;

export type TextureTier = 'high' | 'medium';

// The plan's texture budget per device tier.
export const TIER_CAP_BYTES: Record<TextureTier, number> = {
  high: 300 * MIB,
  medium: 160 * MIB,
};

export interface TierVerdict {
  ok: boolean;
  bytes: number;
  capBytes: number;
  message: string;
}

// A total equal to the cap is inside it; one byte more is not.
export function tierVerdict(bytes: number, tier: TextureTier): TierVerdict {
  const capBytes = TIER_CAP_BYTES[tier];
  const ok = bytes <= capBytes;
  const mib = (n: number) => (n / MIB).toFixed(1);
  return {
    ok,
    bytes,
    capBytes,
    message: ok
      ? `textures use ${mib(bytes)} MiB of the ${mib(capBytes)} MiB ${tier} tier`
      : `unsupported texture tier: the character textures need ${mib(bytes)} MiB and the ${tier} tier allows ${mib(capBytes)} MiB`,
  };
}
