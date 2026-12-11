# Admin sessions

Admin authentication now uses a server-side session with a cryptographically random 32-byte opaque cookie. The database stores only its SHA-256 hash, the user, a password-version fingerprint, timestamps and expiration. No admin JWT/bearer fallback is accepted. JWT configuration is still required for the separate student upload-claim mechanism and for deriving session-specific CSRF tokens.

Production uses the host-only `__Host-met_admin_session` cookie with `HttpOnly`, `Secure`, `SameSite=Strict` and `Path=/`; no Domain is set. Local HTTP development uses `met_admin_session` without Secure. Neither cookie is exposed to frontend JavaScript. Login/session responses contain the safe user profile and a CSRF token, not the session cookie value. The CSRF token lives only in frontend memory and cannot authenticate on its own. Old `token`, `adminUser` and `loginTime` localStorage entries are removed on application startup.

Sessions expire after 8 hours regardless of activity or after 30 minutes without authenticated API activity. The `/api/auth/session` background check never extends idle time. Other authenticated API activity, including an open audit-log screen's polling, counts as activity. Refreshing the page restores the user via that endpoint. Authentication and sensitive responses are not cached.

Logout deletes the current server session and clears its cookie. Other devices retain their separate sessions. Signing in again rotates the current browser's cookie and revokes its previous session. Password changes and superadmin password resets delete all sessions for the affected user in the same database transaction as the password update. Authentication also compares the current password fingerprint, preventing sessions from surviving password changes performed outside the application or a simultaneous old-password login. User deletion cascades session deletion. Role/institute changes revoke affected sessions; each authorized request always uses current database permissions. Requests already being processed at the moment of revocation cannot be recalled.

Changing your own email or password requires your current password. Changing your password signs you out everywhere. Logout failures are shown to the user rather than falsely claiming the server session was revoked. Database outages fail closed. An expired or revoked session returns HTTP 401; the frontend returns to its login gate.

Every non-GET/HEAD/OPTIONS admin request, including file uploads and logout, requires both a trusted Origin and `X-CSRF-Token` bound to the cookie. Login also checks Origin to prevent login CSRF. Public student uploads, checkout and PayU callbacks keep their separate existing authentication/verification rules. Browser CORS permits only configured origins with credentials. This follows [OWASP session guidance](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html).

## Deploy on production

1. Stop the backend and build/deploy frontend and backend together. All previous bearer logins will need to sign in again.
2. Set `NODE_ENV=production`, `CLIENT_URL=https://your-portal-domain`, and `BACKEND_URL=https://your-api-domain`. Use exact origins. Additional trusted browser origins can be listed, comma-separated, in `CORS_ORIGINS`; never use `*`. Production startup rejects missing CLIENT_URL or non-HTTPS configured origins. Keep frontend and API on the same site, preferably the same origin behind `/api`; unrelated domains will not work with SameSite=Strict. Use one consistent hostname in development too.
3. Configure TLS at the reverse proxy. Forward the original scheme correctly, restrict direct backend access, and ensure the existing Express trusted-proxy setting matches the network. Production login refuses requests Express sees as HTTP. Do not disable Secure/SameSite to work around proxy mistakes.
4. From the backend directory run:

```text
npx prisma db execute --schema prisma/schema.prisma --file prisma/sql/add_admin_sessions.sql
npx prisma generate
npm run build
```

The additive, repeatable SQL creates `admin_sessions` and indexes without changing accounts or application data. On Windows, stop the backend before generation to release Prisma's engine DLL. Start the backend and deploy the rebuilt frontend. No new encryption key is required for this change.

5. Verify login cookie flags, reload, logout, password reset, expiry and cross-origin/CSRF rejection. Cookies must never appear in JavaScript, request URLs, log files, screenshots or chat. For server-side automation, old Bearer credentials no longer work; any future integration needs its own explicit authentication design rather than a browser-session bypass.
6. Expired rows are purged on subsequent logins. After restoring a database backup, delete rows from `admin_sessions` before opening traffic so backed-up sessions cannot be resurrected. To revoke every admin session immediately during incident response, clear this table; do not alter account passwords unless the incident requires it.
