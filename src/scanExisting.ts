import 'dotenv/config';
import { scanExistingDocuments } from './utils/scanExistingDocuments';

scanExistingDocuments().then(({ results, reportPath }) => {
  console.log(`Approved: ${results.filter((item) => item.status === 'approved').length}`);
  console.log(`Blocked/not scanned: ${results.filter((item) => item.status !== 'approved').length}`);
  console.log(`Private scan report: ${reportPath}`);
  if (results.some((item) => item.status !== 'approved')) process.exitCode = 1;
}).catch((error) => {
  console.error(`Existing-document scan could not complete: ${error.message}`);
  process.exitCode = 1;
});
