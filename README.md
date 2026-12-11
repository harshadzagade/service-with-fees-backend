# MET Registrar Services & Fees Engine - Backend v2.7

This is the backend server for the MET Registrar Services & Academic Portal. It manages university, AICTE, autonomous, and pharma college records, computes GST and rounding-compliant fee breakdowns, handles PayU checkout transactions with server-side validation, and stores uploaded documents on your own server's disk.

---

## 🛠️ Technology Stack
- **Runtime:** Node.js (v20.9+) with TypeScript (`tsc`)
- **Web Framework:** Express.js with CORS and secure request body parsers
- **ORM & Database:** Prisma ORM with PostgreSQL database driver
- **Security Middlewares:** `express-rate-limit` (brute-force defense)
- **PDF Invoicing:** `pdfkit` dynamic tax invoice compilation
- **File Uploads:** Express raw document uploads to the server filesystem
- **Email Dispatch:** `nodemailer` with dynamic SMTP configurations

---

## Document upload deployment

Superadmins can configure weekly NetApp SMB backups in the Backups tab. See [NetApp backup setup](../netapp_backup_guide.md) for the Ubuntu mount, credentials file, encrypted snapshots, worker service, location changes and recovery. Backups start disabled; install and verify the production worker before enabling them. Run `npm run test:backups` for local backup tests.

- Allowed documents: PDF, JPG/JPEG and PNG, up to 10 MB. The browser checks size before uploading; local storage also enforces the byte limit server-side.
- Every new upload is quarantined, scanned by a local ClamAV daemon, and parsed to confirm its contents match the declared type. Files are published only after both checks pass. Scanning is mandatory in development and production; scanner failures reject uploads with HTTP 503.
- PDFs must be unencrypted and contain pages. PNG/JPEG images must decode successfully, have a single frame, and contain at most 20 million pixels. Checks run in a worker with a 15-second limit; two uploads can be checked concurrently per backend process.
- Documents always use your own server's disk. Set `BACKEND_URL` to the public HTTPS origin in production. Proxy `/api/` to the backend and block `/uploads/` in Nginx.
- Document bytes are available only through the authenticated admin download endpoint. Institute admins are limited to their institute; accountants cannot download attachments. Each file needs a private hash approval record; unapproved/changed files are blocked.
- JWT_SECRET is mandatory (at least 32 random bytes, no known defaults/placeholders). Generate it with `openssl rand -hex 32`. Login uses HS256 with issuer/audience checks and current account permissions. Users must sign in again after this deployment.
- Set Nginx `client_max_body_size 10M` at the HTTPS server level so it applies to `/api/public/upload-local`.
- Set `UPLOAD_DIR` to a persistent absolute directory on Ubuntu, such as `/var/lib/met-registrar/uploads`. Give the backend service user write access and include this directory in your backups. If unset, the backend uses `uploads/` beneath its working directory.
- Quarantine is the sibling directory `UPLOAD_DIR.quarantine`, restricted to the backend user. Keep both directories on the same filesystem for atomic publication. Do not expose quarantine through Nginx. Failed and completed uploads are removed from quarantine; files left by a process crash remain private and need operational cleanup.
- See [Ubuntu production deployment](../ubuntu_deployment_guide.md).
- Run `npm run test:uploads` for upload/download, content validation, quarantine, malware rejection, scanner failures, HTTPS URLs and concurrency checks. Tests use a protocol fixture, not a real antivirus engine. Run `npm run check:scanner` after building to verify the real daemon connection.
- Run `npm run scan:existing` after building to scan original documents and create approval records. Originals are preserved; rejected files remain blocked. See the Ubuntu guide for reports and maintenance instructions.
- Run `npm run test:security` for the complete local suite. Payment state tests use a transactional test double; also verify against staging PostgreSQL and PayU before deployment.

## 🔒 Security Features
1. **API Rate Limiting:**
   - **General Rate Limiter:** Restricts client IPs to a maximum of 300 requests per 15 minutes globally on `/api` routes.
   - **Strict Rate Limiter:** Restricts client IPs to a maximum of 20 requests per 15 minutes on brute-force sensitive endpoints: `/api/auth/login` (admin entry points) and `/api/public/checkout` (checkout request creations).
2. **SQL Injection Immunity:**
   - The database layer queries records strictly utilizing the **Prisma ORM** query APIs (prepared statements). There are zero raw SQL executions, making the database layer immune to injection vectors.
3. **Payment Integrity & Sandbox Isolation:**
   - Server-side expected amount verification compares callback values against the expected total inside the database to prevent payment price tampering.
   - Sandbox mock bypass checks are restricted strictly to non-production environments (`process.env.NODE_ENV !== 'production'`).

---

## 🚀 Getting Started

### 1. Prerequisites
Ensure you have Node.js and PostgreSQL installed.

### 2. Installation
Install the project dependencies:
```bash
npm install
```

### 3. Setup Environment Variables
Create a `.env` file in the root directory:
```env
PORT=5000
# Generate with openssl rand -hex 32; do not use this placeholder.
JWT_SECRET="REPLACE_ME_WITH_A_NEW_RANDOM_SECRET"
DATABASE_URL="postgresql://user:password@localhost:5432/met_registrar?schema=public"

# Persistent document storage on your own Ubuntu server
UPLOAD_DIR="/var/lib/met-registrar/uploads"
CLAMAV_SOCKET="/var/run/clamav/clamd.ctl"
CLAMAV_TIMEOUT_MS=30000

# Public HTTPS origin used for local document uploads behind Nginx
BACKEND_URL="https://academicservices.met.edu"

# PayU Credentials
PAYU_MERCHANT_KEY="your_payu_key"
PAYU_SALT="your_payu_salt"
PAYU_BASE_URL="https://test.payu.in" # sandbox or production URL
```

### 4. Database Setup & Seeding
Run Prisma migrations to construct the database schema and seed the Master Data:
```bash
npx prisma migrate dev --name init
npx prisma db seed
```

### 5. Running the Application
Run the TypeScript development server with hot-reload:
```bash
npm run dev
```

Run production compiling:
```bash
npm run build
npm run start
```

---

## 📦 Directory Structure

Before deploying the updated application, follow the [session setup guide](docs/session-security.md), [settings encryption guide](docs/settings-security.md), and [service template guide](docs/service-templates.md). Apply the additive SQL scripts in `prisma/sql/add_admin_sessions.sql` and `prisma/sql/add_service_templates.sql`, regenerate Prisma, and run `npm run settings:encrypt` with the configured settings encryption key. Deploy the frontend and backend together; existing bearer logins must sign in again.

- `src/index.ts` - Main Express app bootstrapping and middleware registration.
- `src/middleware/rateLimiter.ts` - Rate limiter configurations.
- `src/routes/` - Router controllers:
  - `auth.ts` - Registrar admin login session management.
  - `admin.ts` - Applications audit list, logs, and CRUD operations.
  - `payments.ts` - PayU checkout generation, callbacks, and server signature verification.
  - `public.ts` - Public portal configuration queries.
- `src/utils/` - Dynamic PDF invoice compilers, email senders, local file upload configuration, and PayU hashing engines.
