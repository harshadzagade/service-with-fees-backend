import { Prisma, PrismaClient } from '@prisma/client';

export class PaymentInputError extends Error {}

function checkedAmount(amount: unknown): Prisma.Decimal {
  if (typeof amount !== 'string' || amount.length > 32 || !/^\d+(\.\d{1,2})?$/.test(amount)) {
    throw new PaymentInputError('Invalid payment amount.');
  }
  return new Prisma.Decimal(amount);
}

export async function recordSuccessfulPayment(database: PrismaClient, txnId: string, amount: string, payload: any) {
  const received = checkedAmount(amount);
  if (!txnId || typeof txnId !== 'string') throw new PaymentInputError('Invalid transaction ID.');
  for (let attempt = 0; ; attempt++) {
    try {
      return await database.$transaction(async (tx) => {
        const applications = await tx.application.findMany({
          where: { payuTxnId: txnId },
          include: { service: { include: { institute: true } }, programme: true },
        });
        if (applications.length === 0) throw new PaymentInputError('Transaction not found.');
        const expected = applications.reduce((sum, app) => sum.plus(app.totalAmount), new Prisma.Decimal(0));
        if (!received.equals(expected)) throw new PaymentInputError('Payment amount does not match the application total.');
        const existing = await tx.paymentLog.findUnique({ where: { payuTxnId: txnId } });
        if (existing?.status === 'SUCCESS' && !new Prisma.Decimal(existing.amount).equals(expected)) {
          throw new PaymentInputError('Existing payment amount is inconsistent. Administrator review is required.');
        }
        // Preserve fulfilled applications, including when PayU retries an old callback.
        const updated = await tx.application.updateMany({
          where: { payuTxnId: txnId, status: 'PENDING' }, data: { status: 'SUCCESS' },
        });
        const changed = existing?.status !== 'SUCCESS' || updated.count > 0;
        if (changed) {
          // A previous FAILED log must not prevent a later verified success.
          await tx.paymentLog.upsert({
            where: { payuTxnId: txnId },
            create: { payuTxnId: txnId, amount: received, status: 'SUCCESS', payload },
            update: { amount: received, status: 'SUCCESS', payload },
          });
          const first = applications[0];
          await tx.auditLog.create({ data: {
            userId: null, userEmail: first.studentEmail, userName: first.studentName,
            action: 'PAYMENT_SUCCESSFUL',
            details: { payuTxnId: txnId, amount, repairedPendingApplications: existing?.status === 'SUCCESS',
              instituteCode: first.service.institute.code },
          } });
        }
        return { applications, changed };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error: any) {
      // Simultaneous redirect/webhook requests may conflict; retry the whole transaction.
      if (attempt < 3 && ['P2034', 'P2002'].includes(error.code)) continue;
      throw error;
    }
  }
}

export async function recordFailedPayment(database: PrismaClient, txnId: string, amount: string, payload: any) {
  const received = checkedAmount(amount);
  if (!txnId || typeof txnId !== 'string') throw new PaymentInputError('Invalid transaction ID.');
  for (let attempt = 0; ; attempt++) {
    try {
      await database.$transaction(async (tx) => {
        if (await tx.paymentLog.findUnique({ where: { payuTxnId: txnId } })) return;
        await tx.paymentLog.create({ data: { payuTxnId: txnId, amount: received, status: 'FAILED', payload } });
        await tx.auditLog.create({ data: { userId: null, userEmail: 'anonymous', userName: 'student',
          action: 'PAYMENT_FAILED', details: { payuTxnId: txnId, amount } } });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      return;
    } catch (error: any) {
      if (attempt < 3 && ['P2034', 'P2002'].includes(error.code)) continue;
      throw error;
    }
  }
}
