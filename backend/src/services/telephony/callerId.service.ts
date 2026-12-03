// ─────────────────────────────────────────────────────────────────────────────
// Outbound caller ID resolution.
//
// Every outbound call must show a real number that belongs to this workspace
// (or, as a last resort, the platform's own configured Plivo number). There is
// no hard-coded fallback: if no usable number exists, the call is refused.
// ─────────────────────────────────────────────────────────────────────────────

import { prisma } from '../../utils/prisma.js';
import { logger } from '../../utils/logger.js';
import { sanitizeE164Phone } from './plivo.service.js';

export class CallerIdError extends Error {
  constructor(
    message: string,
    public readonly code: 'CALLER_ID_NOT_OWNED' | 'NO_CALLER_ID',
  ) {
    super(message);
    this.name = 'CallerIdError';
  }
}

/**
 * Pick the number an outbound call is placed from.
 *
 * Order:
 *  1. `requestedFrom`, only if it is one of this workspace's active numbers.
 *  2. The workspace's primary (or any) active Plivo number.
 *  3. The platform number in PLIVO_FROM_NUMBER, if configured.
 * Otherwise a CallerIdError is thrown.
 */
export async function resolveOutboundCallerId(organizationId: string, requestedFrom?: string | null): Promise<string> {
  const numbers = await prisma.plivoNumber.findMany({
    where: { organizationId, isActive: true },
    orderBy: { isPrimary: 'desc' },
    select: { phoneNumber: true },
  });

  if (requestedFrom) {
    const wanted = sanitizeE164Phone(requestedFrom);
    const owned = numbers.find((n) => sanitizeE164Phone(n.phoneNumber) === wanted);
    if (!owned) {
      throw new CallerIdError('The selected caller number does not belong to this workspace', 'CALLER_ID_NOT_OWNED');
    }
    return owned.phoneNumber;
  }

  if (numbers[0]) return numbers[0].phoneNumber;

  const platformNumber = process.env['PLIVO_FROM_NUMBER']?.trim();
  if (platformNumber) {
    logger.warn(`[CallerId] Workspace ${organizationId} has no active number; using the platform number`);
    return platformNumber;
  }

  throw new CallerIdError('No verified caller number is set up for this workspace', 'NO_CALLER_ID');
}
