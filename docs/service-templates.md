# Service templates

In Admin → Academic Services, select **Templates** for the required service. Upload a PDF, DOC or DOCX file (one at a time, at most 10 MB). Multiple templates can be attached to a service. Use Download to check a file or Remove to stop offering it; to replace a template, upload its replacement and remove the old entry. Create a new service first, then open its Templates panel.

Students see **Download forms and templates** in the chosen service's application form. Templates are public blank forms or instructions; do not upload completed student applications or confidential documents here. Institute admins can only manage their institute's services; superadmins can manage all services. Students cannot obtain templates for inactive services/institutes. The existing built-in self-declaration form remains a fallback for duplicate marksheet/diploma services without an uploaded template. Uploaded templates replace that fallback in the displayed template list; student attachment requirements and allowed completed-document formats remain unchanged.

The backend scans every new template with the configured ClamAV service and validates PDF/Word container contents in a bounded worker. Unsupported, damaged, password-protected or macro-containing Word documents are rejected. Scanning failures stop publication. DOCX archives are limited to 2,048 entries and 32 MB of expanded content. Downloads verify the saved file checksum and use attachment/no-sniff headers. Student documents remain private through their existing separate routes.

Files are stored at `UPLOAD_DIR/.service-templates` (or `uploads/.service-templates` by default). Metadata is in PostgreSQL's `service_templates` table. The existing NetApp job backs up this directory as part of the uploads tree, together with the database. Removing a template unpublishes its metadata and preserves the now-inaccessible file for recovery; periodic retention cleanup is a separate maintenance task. Failed uploads normally remove unpublished files, although a process crash can leave an inaccessible orphan.

## Deploy

Stop the backend, install backend dependencies with `npm ci`, then run these commands from the backend directory:

```text
npx prisma db execute --schema prisma/schema.prisma --file prisma/sql/add_service_templates.sql
npx prisma generate
npm run build
```

The additive, repeatable SQL creates one table without modifying existing services/applications. On Windows, stop the running backend before Prisma generation to release the engine DLL. Restart the backend, build/deploy the updated frontend, and refresh the admin page. Configure and verify ClamAV (`npm run check:scanner`); the feature never bypasses an unavailable scanner. Test uploading and downloading a real template after deployment. Do not expose the uploads directory through IIS/Nginx/static hosting.
