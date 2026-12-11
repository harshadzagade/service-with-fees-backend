import * as nodemailer from 'nodemailer';
import { PrismaClient } from '@prisma/client';
import { decryptSetting } from './settingsSecrets';

const prisma = new PrismaClient();

export interface SendEmailParams {
  applications: any[];
  institute: any;
}

export async function sendPaymentSuccessEmail(params: SendEmailParams): Promise<void> {
  const { applications, institute } = params;
  if (!applications || applications.length === 0) return;

  const firstApp = applications[0];
  const studentEmail = firstApp.studentEmail;
  const studentName = firstApp.studentName;
  const studentRollNo = firstApp.studentRollNo;
  const studentPhone = firstApp.studentPhone;
  const programmeName = firstApp.programme?.name || '-';
  const txnId = firstApp.payuTxnId;
  const txnDate = new Date(firstApp.createdAt).toLocaleDateString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });

  const finalTotalAmount = applications.reduce((sum, app) => sum + Number(app.totalAmount), 0);
  const subjectServiceLabel = applications.length === 1
    ? applications[0].service.name
    : `${applications.length} Services`;

  let adminEmails: string[] = [];
  try {
    const admins = await prisma.user.findMany({
      where: { instituteId: institute.id, role: 'INSTITUTE_ADMIN' },
      select: { email: true },
    });
    adminEmails = admins.map(a => a.email);
  } catch (err) {
    console.error('Failed to fetch admin users for email CC:', err);
  }

  const instSmtp = institute.smtpConfig as any;
  const smtpHost = instSmtp?.host || process.env.SMTP_HOST || 'smtp.gmail.com';
  const smtpPort = Number(instSmtp?.port || process.env.SMTP_PORT || 587);
  const smtpUser = instSmtp?.user || process.env.SMTP_USER || 'test@example.com';
  const smtpPass = decryptSetting(instSmtp?.pass, 'smtpPassword') || process.env.SMTP_PASS || '';
  const smtpFrom = instSmtp?.from || process.env.SMTP_FROM || smtpUser || 'noreply@met.edu';

  const ccRecipients: string[] = [];
  if (instSmtp?.ccEmail) ccRecipients.push(instSmtp.ccEmail);
  if (process.env.SMTP_CC) ccRecipients.push(process.env.SMTP_CC);
  if (process.env.ADMIN_EMAIL) ccRecipients.push(process.env.ADMIN_EMAIL);
  adminEmails.forEach((email) => {
    if (email && !ccRecipients.includes(email)) ccRecipients.push(email);
  });
  const finalCcString = ccRecipients.join(', ');

  console.log(`Configuring SMTP for ${institute.name} via ${smtpHost}:${smtpPort}...`);

  try {
    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpPort === 465,
      auth: { user: smtpUser, pass: smtpPass },
    });

    const serviceRowsHtml = applications.map((app) => {
      const isExempt = app.service.isGstExempt;
      const total = Number(app.totalAmount);
      const calcType = app.service.feeCalculationType;
      const submitted = (app.submittedData || {}) as any;

      // Detect copies/quantity from submitted form data
      let copiesLabel = '';
      if (calcType === 'FLAT_COPY_WISE' || calcType === 'BASE_PLUS_ADDITIONAL') {
        const qtyKey = Object.keys(submitted).find((k: string) =>
          k.toLowerCase().includes('copies') ||
          k.toLowerCase().includes('quantity') ||
          k.toLowerCase().includes('qty')
        );
        const qty = qtyKey ? Number(submitted[qtyKey]) : 1;
        const count = isNaN(qty) || qty < 1 ? 1 : qty;
        copiesLabel = `${count} ${count === 1 ? 'Copy' : 'Copies'}`;
      } else if (calcType === 'SEMESTER_WISE') {
        const semKey = Object.keys(submitted).find((k: string) =>
          k.toLowerCase().includes('semester') || k.toLowerCase().includes('sem')
        );
        const sems = semKey ? submitted[semKey] : null;
        const semCount = Array.isArray(sems) ? sems.length : (sems ? 1 : 0);
        copiesLabel = `${semCount} Semester${semCount !== 1 ? 's' : ''}`;
      }

      // Build the subtitle row (copies left, GST right)
      const hasSubtitle = copiesLabel || !isExempt;
      const subtitleRow = hasSubtitle
        ? `<tr>
            <td style="font-size:12px;color:#6b7280;padding-top:2px;">${copiesLabel}</td>
            <td style="text-align:right;font-size:12px;color:#6b7280;padding-top:2px;">${isExempt ? '' : 'Including GST (18%)'}</td>
           </tr>`
        : '';

      return `<div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:6px;padding:14px 16px;margin-bottom:10px;">
        <table style="width:100%;border-collapse:collapse;font-size:13px;">
          <tr>
            <td style="font-weight:bold;color:#111827;font-size:14px;padding-bottom:2px;">${app.service.name}</td>
            <td style="text-align:right;font-weight:bold;color:#ED1C24;font-size:15px;padding-bottom:2px;">Rs. ${total.toFixed(2)}</td>
          </tr>
          ${subtitleRow}
        </table>
      </div>`;
    }).join('');

    const htmlContent = `<!DOCTYPE html>
    <html>
    <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
    <body style="margin:0;padding:0;background-color:#f3f4f6;font-family:Arial,sans-serif;">
    <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f3f4f6;padding:30px 0;">
    <tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" style="background-color:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
      <tr>
        <td style="background-color:#ED1C24;padding:24px 30px;text-align:center;">
          <h1 style="margin:0;color:#ffffff;font-size:20px;font-weight:bold;">${institute.name}</h1>
        </td>
      </tr>
      <tr>
        <td style="padding:30px 30px 10px 30px;">
          <p style="margin:0 0 6px 0;font-size:15px;color:#111827;">Dear <span style="color:#ED1C24;font-weight:bold;">${studentName}</span>,</p>
          <p style="margin:0 0 20px 0;font-size:14px;color:#374151;">Greetings from ${institute.name}, Mumbai.</p>
          <p style="margin:0 0 20px 0;font-size:14px;color:#374151;">Your payment has been processed successfully. Below are your payment details:</p>

          <div style="background-color:#f9fafb;border:1px solid #e5e7eb;border-radius:6px;padding:16px 18px;margin-bottom:24px;">
            <table style="width:100%;border-collapse:collapse;font-size:13px;">
              <tr><td style="padding:5px 0;font-weight:bold;color:#ED1C24;width:45%;">Transaction ID:</td><td style="padding:5px 0;color:#111827;font-family:monospace;">${txnId}</td></tr>
              <tr><td style="padding:5px 0;font-weight:bold;color:#ED1C24;">Name:</td><td style="padding:5px 0;color:#111827;">${studentName}</td></tr>
              <tr><td style="padding:5px 0;font-weight:bold;color:#ED1C24;">Date &amp; Time:</td><td style="padding:5px 0;color:#111827;">${txnDate}</td></tr>
              <tr><td style="padding:5px 0;font-weight:bold;color:#ED1C24;">Roll No:</td><td style="padding:5px 0;color:#111827;">${studentRollNo}</td></tr>
              <tr><td style="padding:5px 0;font-weight:bold;color:#ED1C24;">Programme:</td><td style="padding:5px 0;color:#111827;">${programmeName}</td></tr>
              <tr><td style="padding:5px 0;font-weight:bold;color:#ED1C24;">Contact:</td><td style="padding:5px 0;color:#111827;">${studentPhone}</td></tr>
              <tr><td style="padding:5px 0;font-weight:bold;color:#ED1C24;">Payment Gateway:</td><td style="padding:5px 0;color:#111827;">PayU</td></tr>
            </table>
          </div>

          <p style="font-size:14px;font-weight:bold;color:#111827;margin:0 0 10px 0;">Services Applied:</p>
          ${serviceRowsHtml}

          <div style="border-top:2px solid #ED1C24;margin-top:6px;padding-top:12px;text-align:right;">
            <span style="font-size:15px;font-weight:bold;color:#111827;">Total Amount Paid: </span>
            <span style="font-size:17px;font-weight:bold;color:#ED1C24;">Rs. ${finalTotalAmount.toFixed(2)}</span>
          </div>

          <div style="text-align:center;margin:20px 0;">
            <span style="display:inline-block;background-color:#dcfce7;color:#166534;font-size:13px;font-weight:bold;padding:6px 18px;border-radius:20px;border:1px solid #bbf7d0;">
              &#10003; PAYMENT CONFIRMED
            </span>
          </div>
        </td>
      </tr>
      <tr>
        <td style="background-color:#f9fafb;border-top:1px solid #e5e7eb;padding:16px 30px;text-align:center;">
          <p style="margin:0;font-size:12px;color:#9ca3af;">
            This is an automated notification. Please do not reply to this email.<br>
            If you have any queries, please contact the Admin Desk for further details.
          </p>
        </td>
      </tr>
    </table>
    </td></tr>
    </table>
    </body>
    </html>`;

    const mailOptions: nodemailer.SendMailOptions = {
      from: `"${institute.name}" <${smtpFrom}>`,
      to: studentEmail,
      subject: `Payment Confirmed - ${subjectServiceLabel} | ${institute.name}`,
      html: htmlContent,
    };

    if (finalCcString) {
      mailOptions.cc = finalCcString;
      console.log(`Adding CC recipients: ${finalCcString}`);
    }

    await transporter.sendMail(mailOptions);
    console.log(`Payment confirmation email sent successfully to ${studentEmail}`);
  } catch (error) {
    console.error('SMTP Error: Failed to send payment confirmation email.');
    console.error(error);
  }
}
