import { Router, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { verifyPayUHash } from '../utils/payuHasher';
import { sendPaymentSuccessEmail } from '../utils/emailSender';
import { PaymentInputError, recordSuccessfulPayment, recordFailedPayment } from '../utils/paymentProcessor';
import { decryptSetting } from '../utils/settingsSecrets';

export function createPaymentsRouter(database = new PrismaClient(), sendEmail = sendPaymentSuccessEmail) {
  const router = Router();

  async function verifyCallback(payload: any) {
    if (!payload || typeof payload.txnid !== 'string' || !payload.txnid || typeof payload.status !== 'string') {
      throw new PaymentInputError('Invalid payment callback.');
    }
    const first = await database.application.findFirst({
      where: { payuTxnId: payload.txnid }, include: { service: { include: { institute: true } } },
    });
    if (!first) throw new PaymentInputError('Transaction not found.');
    const institute = first.service.institute;
    const merchantKey = decryptSetting(institute.payuMerchantKey, 'payuMerchantKey') || 'DEFAULT_SANDBOX_KEY';
    const merchantSalt = decryptSetting(institute.payuSalt, 'payuSalt') || 'DEFAULT_SANDBOX_SALT';
    if (process.env.NODE_ENV === 'production'
      && (!institute.payuMerchantKey || !institute.payuSalt || /MOCK|DEFAULT_SANDBOX/.test(merchantKey))) {
      throw new Error('Production payment merchant configuration is missing.');
    }
    if (payload.key !== merchantKey) throw new PaymentInputError('Incorrect payment merchant.');
    const sandbox = process.env.NODE_ENV !== 'production'
      && (merchantKey === 'DEFAULT_SANDBOX_KEY' || merchantKey.includes('MOCK'));
    if (!sandbox && (typeof payload.hash !== 'string'
      || !verifyPayUHash({ ...payload, salt: merchantSalt }, payload.hash))) {
      throw new PaymentInputError('Hash verification failed.');
    }
  }

  async function succeed(payload: any) {
    const result = await recordSuccessfulPayment(database, payload.txnid, payload.amount, payload);
    if (result.changed) {
      // External work starts only after the transaction has committed.
      void sendEmail({ applications: result.applications, institute: result.applications[0].service.institute })
        .catch((error) => console.error('Payment email failed after commit:', error));
    }
  }

  function failure(error: unknown, res: Response) {
    if (error instanceof PaymentInputError) return res.status(400).json({ error: error.message });
    console.error('Payment processing failed:', error);
    return res.status(500).json({ error: 'Payment processing failed. Please contact the administrator if you were charged.' });
  }

  router.post('/callback/success', async (req: Request, res: Response) => {
    try {
      await verifyCallback(req.body);
      if (req.body.status !== 'success') throw new PaymentInputError('Payment has not succeeded.');
      await succeed(req.body);
      const query = new URLSearchParams({ txnId: req.body.txnid, amount: req.body.amount });
      res.redirect(`${process.env.CLIENT_URL || 'http://localhost:5173'}/success?${query}`);
    } catch (error) { failure(error, res); }
  });

  router.post('/callback/failure', async (req: Request, res: Response) => {
    try {
      await verifyCallback(req.body);
      if (!['failure', 'failed'].includes(req.body.status)) throw new PaymentInputError('Invalid failure callback status.');
      await recordFailedPayment(database, req.body.txnid, req.body.amount, req.body);
      const query = new URLSearchParams({ txnId: req.body.txnid });
      res.redirect(`${process.env.CLIENT_URL || 'http://localhost:5173'}/failure?${query}`);
    } catch (error) { failure(error, res); }
  });

  router.post('/webhook', async (req: Request, res: Response) => {
    try {
      await verifyCallback(req.body);
      if (req.body.status === 'success') await succeed(req.body);
      else if (['failure', 'failed'].includes(req.body.status)) {
        await recordFailedPayment(database, req.body.txnid, req.body.amount, req.body);
      }
      res.json({ status: 'OK' });
    } catch (error) { failure(error, res); }
  });
  return router;
}

export default createPaymentsRouter();
