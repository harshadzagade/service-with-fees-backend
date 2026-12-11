CREATE TABLE IF NOT EXISTS "service_templates" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "service_id" TEXT NOT NULL REFERENCES "services"("id") ON DELETE CASCADE,
  "file_name" TEXT NOT NULL,
  "stored_name" TEXT NOT NULL UNIQUE,
  "file_type" TEXT NOT NULL,
  "size" INTEGER NOT NULL CHECK ("size" > 0 AND "size" <= 10485760),
  "sha256" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "service_templates_service_id_idx" ON "service_templates"("service_id");
