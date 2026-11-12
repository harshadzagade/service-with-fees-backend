import { PrismaClient } from '@prisma/client';
import { AuthenticatedRequest } from '../middleware/auth';

export class ServiceAvailabilityError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

export async function changeServiceAvailability(database: PrismaClient, user: NonNullable<AuthenticatedRequest['user']>,
  id: string, isActive: unknown) {
  if (!['SUPERADMIN', 'INSTITUTE_ADMIN'].includes(user.role)
    || (user.role === 'INSTITUTE_ADMIN' && !user.instituteId)) {
    throw new ServiceAvailabilityError(403, 'An administrator with an institute assignment is required.');
  }
  if (typeof isActive !== 'boolean') throw new ServiceAvailabilityError(400, 'isActive must be true or false.');
  return database.$transaction(async (tx) => {
    const existing = await tx.service.findFirst({ where: {
      id, ...(user.role === 'SUPERADMIN' ? {} : { instituteId: user.instituteId }),
    } });
    if (!existing) throw new ServiceAvailabilityError(404, 'Service not found for your institute.');
    const service = await tx.service.update({ where: { id }, data: { isActive },
      include: { institute: { select: { name: true } } } });
    if (existing.isActive !== isActive) {
      await tx.auditLog.create({ data: { userId: user.id, userEmail: user.email, userName: user.name || user.email,
        action: isActive ? 'ACTIVATE_SERVICE' : 'DEACTIVATE_SERVICE',
        details: { id, name: service.name, instituteId: service.instituteId, from: existing.isActive, to: isActive },
      } });
    }
    return service;
  });
}
