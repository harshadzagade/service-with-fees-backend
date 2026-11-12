-- Additive PostgreSQL change for existing deployments without a Prisma migration baseline.
-- Existing services remain active. No application/payment history is removed.
ALTER TABLE "services" ADD COLUMN IF NOT EXISTS "is_active" BOOLEAN NOT NULL DEFAULT TRUE;
CREATE INDEX IF NOT EXISTS "services_institute_id_is_active_idx" ON "services" ("institute_id", "is_active");
