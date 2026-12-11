import { Router, Request, Response } from 'express';
import { PrismaClient, FeeCalculationType } from '@prisma/client';
import { calculateFee } from '../utils/feeCalculator';
import { generatePayUHash } from '../utils/payuHasher';
import { verifyUploadClaim, DocumentAccessError } from '../utils/documentStore';
import { isValidDocument } from '../utils/fileUploader';
import { decryptSetting } from '../utils/settingsSecrets';

export function createPublicRouter(prisma = new PrismaClient()) {
const router = Router();

// 1. Get all active institutes
router.get('/institutes', async (req: Request, res: Response) => {
  try {
    const institutes = await prisma.institute.findMany({
      where: { status: 'ACTIVE' },
      select: {
        id: true,
        name: true,
        code: true,
      },
    });
    res.json(institutes);
  } catch (error) {
    console.error('Fetch institutes error:', error);
    res.status(500).json({ error: 'Failed to fetch institutes' });
  }
});

// 2. Get programmes for an institute
router.get('/institutes/:id/programmes', async (req: Request, res: Response) => {
  try {
    const programmes = await prisma.programme.findMany({
      where: { instituteId: req.params.id },
      select: {
        id: true,
        name: true,
        category: true,
        duration: true,
      },
    });
    res.json(programmes);
  } catch (error) {
    console.error('Fetch programmes error:', error);
    res.status(500).json({ error: 'Failed to fetch programmes' });
  }
});

// 3. Get services for an institute
router.get('/institutes/:id/services', async (req: Request, res: Response) => {
  try {
    const services = await prisma.service.findMany({
      where: { instituteId: req.params.id, isActive: true, institute: { status: 'ACTIVE' } },
    });
    res.json(services);
  } catch (error) {
    console.error('Fetch services error:', error);
    res.status(500).json({ error: 'Failed to fetch services' });
  }
});

// 6. Checkout - Calculate Pricing, Create PENDING applications, and build PayU Request payload
router.post('/checkout', async (req: Request, res: Response) => {
  const {
    studentEmail,
    studentName,
    studentPhone,
    studentRollNo,
    instituteId,
    programmeId,
    cart, // Array of { serviceId, submittedData, files: Array<{ fileName, s3Url, fileType }> }
  } = req.body;

  if (
    !studentEmail ||
    !studentName ||
    !studentPhone ||
    !studentRollNo ||
    !instituteId ||
    !programmeId ||
    !cart ||
    !Array.isArray(cart) ||
    cart.length === 0
  ) {
    return res.status(400).json({ error: 'Missing required student or cart fields' });
  }

  try {
    // Validate every attachment before creating any application rows.
    for (const item of cart) {
      if (!item || typeof item.serviceId !== 'string' || (item.files !== undefined && !Array.isArray(item.files))) {
        return res.status(400).json({ error: 'Invalid cart attachments.' });
      }
      for (const file of item.files || []) {
        if (!file || !isValidDocument(file.fileName, file.fileType)) {
          return res.status(400).json({ error: 'Invalid document name or type.' });
        }
        await verifyUploadClaim(file?.s3Url, file?.fileType, file?.uploadToken);
      }
    }
    const institute = await prisma.institute.findUnique({ where: { id: instituteId } });
    if (!institute) return res.status(404).json({ error: 'Institute not found' });
    if (institute.status !== 'ACTIVE') return res.status(400).json({ error: 'This institute is currently inactive.' });
    // Resolve credentials before creating applications; corrupt/missing production config must fail closed.
    const merchantKey = decryptSetting(institute.payuMerchantKey, 'payuMerchantKey') || 'DEFAULT_SANDBOX_KEY';
    const merchantSalt = decryptSetting(institute.payuSalt, 'payuSalt') || 'DEFAULT_SANDBOX_SALT';
    if (process.env.NODE_ENV === 'production' && (!institute.payuMerchantKey || !institute.payuSalt || /MOCK|DEFAULT_SANDBOX/.test(merchantKey))) {
      throw new Error('Production payment merchant configuration is missing.');
    }

    const programme = await prisma.programme.findUnique({ where: { id: programmeId } });
    if (!programme) return res.status(404).json({ error: 'Programme not found' });
    if (programme.instituteId !== instituteId) return res.status(400).json({ error: 'Programme does not belong to this institute.' });

    // Check the whole cart before creating rows, including stale forms opened before deactivation.
    const activeServices = await prisma.service.findMany({
      where: { id: { in: cart.map((item: any) => item.serviceId) }, instituteId, isActive: true },
    });
    const serviceById = new Map(activeServices.map((service) => [service.id, service]));
    if (cart.some((item: any) => !serviceById.has(item.serviceId))) {
      return res.status(400).json({ error: 'A selected service is inactive or unavailable for this institute. Please refresh and select an active service.' });
    }

    const txnId = `MET_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const createdApplications = [];
    let cartTotalAmount = 0;
    const serviceNames: string[] = [];

    // Process each cart item to calculate GST-compliant fees and store as PENDING application
    for (const item of cart) {
      const service = serviceById.get(item.serviceId)!;

      serviceNames.push(service.name);

      // Perform backend calculations
      const breakdown = calculateFee(
        service.feeCalculationType,
        Number(service.basePrice),
        Number(service.additionalPrice),
        Number(service.gstRate),
        service.isGstExempt,
        item.submittedData,
        service.includedQuantity
      );

      cartTotalAmount += breakdown.totalAmount;

      // Save application with status PENDING
      const application = await prisma.application.create({
        data: {
          studentEmail,
          studentName,
          studentPhone,
          studentRollNo,
          programmeId,
          serviceId: service.id,
          submittedData: item.submittedData,
          baseAmount: breakdown.baseAmount,
          gstAmount: breakdown.gstAmount,
          cgstAmount: breakdown.cgstAmount,
          sgstAmount: breakdown.sgstAmount,
          roundOff: breakdown.roundOff,
          totalAmount: breakdown.totalAmount,
          status: 'PENDING',
          payuTxnId: txnId,
        },
      });

      // Save associated documents if uploaded
      if (item.files && Array.isArray(item.files)) {
        for (const file of item.files) {
          await prisma.document.create({
            data: {
              applicationId: application.id,
              fileName: file.fileName,
              s3Url: file.s3Url,
              fileType: file.fileType,
            },
          });
        }
      }

      createdApplications.push(application);
    }

    // Build PayU Request Hash
    const productInfo = serviceNames.join(', ').substring(0, 80); // PayU limit

    const payuHashParams = {
      key: merchantKey,
      txnid: txnId,
      amount: cartTotalAmount.toString(),
      productinfo: productInfo,
      firstname: studentName.split(' ')[0], // First name only
      email: studentEmail,
      salt: merchantSalt,
    };

    const hash = generatePayUHash(payuHashParams);

    res.json({
      txnId,
      totalAmount: cartTotalAmount,
      payuParams: {
        key: payuHashParams.key,
        txnid: payuHashParams.txnid,
        amount: payuHashParams.amount,
        productinfo: payuHashParams.productinfo,
        firstname: payuHashParams.firstname,
        email: payuHashParams.email,
        phone: studentPhone,
        hash: hash,
        surl: `${process.env.BACKEND_URL || 'http://localhost:5000'}/api/payments/callback/success`,
        furl: `${process.env.BACKEND_URL || 'http://localhost:5000'}/api/payments/callback/failure`,
      },
    });
  } catch (error) {
    if (error instanceof DocumentAccessError) return res.status(error.status).json({ error: error.message });
    console.error('Checkout error:', error);
    res.status(500).json({ error: 'Checkout failed due to internal error' });
  }
});

return router;
}

export default createPublicRouter();
