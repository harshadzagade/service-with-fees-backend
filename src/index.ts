import express from 'express';
import cors from 'cors';
import * as dotenv from 'dotenv';
import * as fs from 'fs';
import { apiLimiter, strictLimiter } from './middleware/rateLimiter';

// Load env configuration
dotenv.config();
import './config/security';
import { requireSettingsEncryptionKey } from './utils/settingsSecrets';
import { allowedSessionOrigins } from './utils/adminSessions';
requireSettingsEncryptionKey();
const sessionOrigins = allowedSessionOrigins();
import documentsRouter, { blockPublicDocuments } from './routes/documents';

// Initialize Express App
const app = express();
const PORT = process.env.PORT || 5000;

// trust proxy is critical for resolving client IPs correctly behind load balancers/proxies
app.set('trust proxy', 1);

// Enable CORS
app.use(cors({
  origin: (origin, callback) => callback(null, !origin || sessionOrigins.includes(origin)),
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'X-CSRF-Token'],
}));

// Apply Rate Limiters
// Enforce strict rate limit on brute-force sensitive routes (login, checkout creation)
app.use('/api/auth/login', strictLimiter);
app.use('/api/public/checkout', strictLimiter);

// Enforce general rate limiter on all API endpoints
app.use('/api', apiLimiter);

// Handle raw document bodies before the general JSON/form parsers consume them.
import uploadsRouter from './routes/uploads';
import { getUploadsDirectory } from './utils/fileUploader';
app.use('/api/public', uploadsRouter);

// Express Parser Middlewares
app.use(express.json());
// URL Encoded parsing is absolutely essential for handling PayU post-back callbacks
app.use(express.urlencoded({ extended: true }));

// Ensure uploads folder exists locally
const uploadsPath = getUploadsDirectory();
if (!fs.existsSync(uploadsPath)) {
  fs.mkdirSync(uploadsPath, { recursive: true });
  console.log(`Created uploads folder at: ${uploadsPath}`);
}

// Never serve document files directly, even to callers who know an old URL.
app.use('/uploads', blockPublicDocuments);

// Import routers
import authRouter from './routes/auth';
import publicRouter from './routes/public';
import paymentsRouter from './routes/payments';
import adminRouter from './routes/admin';
import backupsRouter from './routes/backups';
import serviceStatusRouter from './routes/serviceStatus';
import serviceTemplatesRouter from './routes/serviceTemplates';

// Register routes
app.use('/api/auth', authRouter);
app.use('/api/public', publicRouter);
app.use('/api/payments', paymentsRouter);
app.use('/api/admin', adminRouter);
app.use('/api/admin/documents', documentsRouter);
app.use('/api/admin/backups', backupsRouter);
app.use('/api/admin/services', serviceStatusRouter);
app.use('/api', serviceTemplatesRouter);

// Basic root route
app.get('/', (req, res) => {
  res.json({
    message: 'MET Academic Services & Verification Portal Backend is running.',
    version: '2.0.0 (Detailed MVP)',
    status: 'Healthy',
  });
});

// Global 404 Route handler
app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

// Global error handling middleware
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('Unhandled Server Error:', err);
  res.status(500).json({ error: 'Internal server error occurred' });
});

// Start Server
app.listen(PORT, () => {
  console.log(`=========================================`);
  console.log(` MET Registrar Portal Backend Server     `);
  console.log(` Listening on: http://localhost:${PORT}  `);
  console.log(` Mode: Development / Local Sandbox      `);
  console.log(`=========================================`);
});
