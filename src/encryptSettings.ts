import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { migrateInstituteSettings, redactSettingsAudit, requireSettingsEncryptionKey } from './utils/settingsSecrets';

const prisma = new PrismaClient();
async function main() {
  requireSettingsEncryptionKey();
  const counts = await prisma.$transaction(async tx => {
    let institutes = 0;
    let audits = 0;
    for (const institute of await tx.institute.findMany()) {
      const result = migrateInstituteSettings(institute);
      if (result.changed) {
        await tx.institute.update({ where: { id: institute.id }, data: result.data });
        institutes++;
      }
    }
    // Old versions recorded raw settings in update diffs. Remove those copies too.
    for (const log of await tx.auditLog.findMany({ where: { action: { in: ['CREATE_INSTITUTE', 'UPDATE_INSTITUTE'] } } })) {
      const details = redactSettingsAudit(log.details);
      if (JSON.stringify(details) !== JSON.stringify(log.details)) {
        await tx.auditLog.update({ where: { id: log.id }, data: { details } });
        audits++;
      }
    }
    return { institutes, audits };
  }, { timeout: 120000 });
  console.log(`Settings migration complete: ${counts.institutes} institutes encrypted, ${counts.audits} audit entries redacted. No credential values displayed.`);
}
main().catch(() => {
  console.error('Settings migration failed and was rolled back. Check database access and SETTINGS_ENCRYPTION_KEY.');
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
