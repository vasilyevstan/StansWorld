import { PROTOCOL_VERSION } from '@stansworld/protocol';

export function describeHealth(body: unknown): string {
  if (typeof body !== 'object' || body === null) return 'Server unreachable';
  const { ok, protocolVersion } = body as { ok?: unknown; protocolVersion?: unknown };
  if (ok !== true) return 'Server unreachable';
  if (protocolVersion !== PROTOCOL_VERSION) return 'Out of date — reload this page';
  return `Server online · protocol v${PROTOCOL_VERSION}`;
}
