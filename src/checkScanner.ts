import 'dotenv/config';
import { scanDocument } from './utils/uploadSecurity';

scanDocument(Buffer.from('Registrar portal scanner connectivity check.')).then(() => {
  console.log('Local ClamAV scanner is available and returned a clean result.');
}).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
