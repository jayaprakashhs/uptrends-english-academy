# Supabase Database, Security & Super-Admin Setup for Uptrend's English Academy

This guide details the complete database schema, Row-Level Security (RLS) policies, and Super-Admin provisioning for the **Uptrend's English Academy** (Davangere, Karnataka) platform.

---

## Password Recovery Configuration

The application uses Supabase Auth for password recovery; it does not store or
update passwords in `admin_profiles`. Self-service recovery is available to
Staff, Admin, and Super Admin from the Admin Login page. An active Super Admin
can also request a recovery email for a Staff or Admin account through the
authenticated Worker API.

The repository does not contain the project's current Supabase Auth URL
Configuration, email template, or SMTP settings, so their deployed values
cannot be verified here. Configure and verify them in the Supabase Dashboard:

1. In **Authentication → URL Configuration**, set the **Site URL** to
   `https://admin.uptrendsenglishacademy.in`.
2. Add this exact **Redirect URL** to the allowed redirect URLs:
   `https://admin.uptrendsenglishacademy.in/admin/reset-password`.
   Do not add a wildcard or accept caller-provided redirect URLs. The
   application always sends this fixed URL to Supabase Auth.
3. In **Authentication → Email Templates → Reset Password**, retain Supabase's
   confirmation link (`{{ .ConfirmationURL }}`) so Supabase verifies the
   recovery token before redirecting to the password update page. Apply the
   academy's approved name, logo, and colors where the template supports them.
4. In **Authentication → SMTP Settings**, verify the project's configured
   delivery provider, sender identity, and delivery status. Application
   Resend settings do not configure Supabase Auth email delivery. Use the
   academy-approved sender values already managed by the project; do not put
   SMTP credentials in this repository or frontend environment.

No database migration or new Worker secret is required. The management
endpoint resolves the target Auth user's registered email from its linked
`admin_profiles.id` using the Worker-only service credential, and verifies the
requesting user's active Super Admin role server-side before sending recovery.

---

## 1. Migration File

The complete, self-contained migration script is located at:
`supabase/migrations/20261024_complete_schema_and_super_admin.sql`

The files `001_initial_schema.sql`, `20261024_complete_schema_and_super_admin.sql`,
and `20261024000000_create_uptrends_schema.sql` are overlapping historical
bootstrap snapshots, not sequential setup steps. They create policies with
duplicate names, so applying them together can stop a fresh setup before later
migrations run. For a fresh database using the documented SQL Editor workflow,
apply `20261024_complete_schema_and_super_admin.sql` once, then apply the
subsequent migrations in the order described below. Do not replay a bootstrap
snapshot on an existing database; verify its migration history and apply only
the pending forward migrations. Existing bootstrap files are retained unchanged.

It creates:
- **13 Database Tables** in schema `public`:
  1. `admin_profiles` (Admin & Staff roles, activation status, audit timestamps)
  2. `programs` (English courses, levels, duration, target audience)
  3. `applications` (Student admission submissions with reference codes, contact, qualification, passport photo key)
  4. `application_notifications` (Transactional email delivery history and PDF attachment flags)
  5. `callback_requests` (Immediate student call-back requests)
  6. `contact_enquiries` (General inquiries, message details, read status)
  7. `reviews` (Student testimonials, ratings, published status)
  8. `media_items` (YouTube video embeds and gallery covers)
  9. `announcements` (Moving ticker notices with toggleable active status)
  10. `team_members` (Faculty profiles, designations, biographies)
  11. `site_content` (Structured sections: Philosophy, Journey, Mission, Vision, Video Sections)
  12. `faqs` (Frequently Asked Questions)
  13. `site_branding` (Academy brand identity, logos, colors, official PDF path, specifically incorporating `favicon_url`, `footer_logo_url`, `main_logo_alt`, and `logo_alt`)
- **Query Performance Indexes** on frequent lookups (`application_reference`, `status`, `email`, `slug`, `is_published`, etc.)
- **Recursion-Safe Security Functions** with `SECURITY DEFINER SET search_path = public` to prevent infinite recursion during RLS checks:
  - `public.get_current_user_role()`
  - `public.is_admin_or_staff()`
  - `public.is_admin()`
  - `public.is_super_admin()`
- **Strict Row-Level Security (RLS) Policies** on all 13 tables (public read where applicable, staff/admin/super_admin gated writes)
- **Production Seed Data** for all programs, FAQs, testimonials, media, content, and site branding
- **First Super Admin Provisioning** for target User UID: `59bbb687-4e0d-47f7-b458-5a91955f915d`

---

## 2. How to Run the SQL Migration in Supabase

1. Open your browser and log into your [Supabase Project Dashboard](https://supabase.com/dashboard).
2. Select your project (`postgres` database).
3. In the left navigation menu, click on the **SQL Editor** icon (`>_`).
4. Click **New Query** (or the `+` button in the tabs).
5. Open `supabase/migrations/20261024_complete_schema_and_super_admin.sql` from this codebase, copy its entire contents, and paste it into the Supabase SQL Editor.
6. Click **Run** (or press `Cmd + Enter` / `Ctrl + Enter`).
7. Inspect the Results panel:
   - All 13 tables are created.
   - Indexes and security functions are compiled.
   - RLS is enabled on all tables.
   - Seed data is loaded.
   - Super Admin profile is provisioned for UID `59bbb687-4e0d-47f7-b458-5a91955f915d`.

## 2.1. Add the Separate Demo Class Request Workflow

After applying the main schema migration, apply
`supabase/migrations/20261029000000_demo_class_requests.sql` in the Supabase SQL
Editor. This creates a separate `demo_class_requests` table with its own
statuses and staff access through the server-side API. Demo applicant photos
are stored under the private `demo-class-requests/` prefix in the
`APPLICATION_MEDIA` R2 bucket; they are not stored in admission application
records or made public.

After that table migration, apply
`supabase/migrations/20261206000000_demo_class_request_internal_notes.sql`.
It adds a nullable `internal_notes` text column without changing existing
requests. Staff, Admin, and Super Admin can view and update notes through the
authenticated admin API; the endpoint updates only the notes field. Existing
RLS and grants keep direct browser-role access revoked, and notes are not
included in public demo-request responses or applicant email notifications.

Apply `supabase/migrations/20261206000002_demo_class_request_program_name.sql`
to add the nullable `program_name` field used by new demo requests. The field
is nullable so existing requests remain unchanged; new public submissions
require an available program. The demo and callback forms use the same
published Programs catalogue.

The existing `APPLICATION_NOTIFICATION_EMAIL`, `RESEND_API_KEY`, and
`RESEND_FROM_EMAIL` settings are used for demo-request email notifications. No
new environment variables are required.

## Callback Request Internal Notes

After applying `supabase/migrations/20261031000000_callback_request_access_and_status.sql`,
apply `supabase/migrations/20261206000001_callback_request_internal_notes.sql`.
It adds a nullable `internal_notes` column without changing existing callback
requests and grants authenticated users the column-level update privilege.
Existing RLS policies limit row access to academy staff and administrators;
the admin API also verifies active Staff, Admin, and Super Admin profiles.
Notes are returned only by the authenticated admin callback endpoint and are
not part of public callback submission or applicant-facing notifications.
The callback badge broadcast remains limited to inserts, deletes, and status
changes, so saving notes does not emit a notification or trigger email delivery.

## 2.2. Contact Validation and Request Uniqueness

The migration
`supabase/migrations/20261030000006_prevent_duplicate_application_contacts.sql`
adds a private contact registry and database triggers for `applications`,
`callback_requests`, and `demo_class_requests`. The protected
`check_application_contact_duplicate` RPC is available only to `service_role`;
it is called only by trusted server-side submission handlers. There is no
public contact-preflight endpoint. After applying
`supabase/migrations/20261105000002_allow_multiple_applications_per_contact.sql`,
applications may reuse normalized email addresses and Indian mobile numbers;
each submission creates a separate application. The per-form duplicate
validation remains enabled for callback and demo-class requests, with unique
registry indexes preserving those protections. The migration does not alter
application records, ID-generation rules, RLS, or authorization.

No existing student records need to be removed or changed. Application
references continue to be generated on submission, and Student IDs continue to
be generated when an application is accepted. No new environment variables are
required; the existing server-side Supabase service-role key is used for
callback and demo duplicate validation.

## 2.3. Official Admission Documents and Retained Payment History

The historical migrations
`20261031000004_official_document_payment_versions.sql`,
`20261031000005_payment_document_audit_recovery.sql`,
`20261101000008_remove_fee_dependencies_from_payments.sql`, and
`20261102000003_separate_application_and_payment_retention.sql` created
payment/audit records and payment-update issuance snapshots. These migration
files remain in the repository as immutable history; their tables, existing
records, audit evidence, notification history, and R2 objects are not deleted.

After applying the existing application-deletion migrations, apply the
forward-only `supabase/migrations/20261105000004_disable_payment_operations.sql`.
It revokes execution of payment mutation and payment-document enqueue RPCs and
revokes direct API-role access to the private payment, agreement, audit, and
baseline tables. It does not drop functions or tables, alter application
deletion functions, or delete payment data, issued documents, PDFs, or storage
objects. Security-definer application/document functions continue to run as
their owner. The active application has no payment list/create/update/delete
or receipt-generation/download/email API routes or UI.

Existing official-document history remains available to Admin and Super Admin,
including previously issued payment-update PDFs when the original R2 object
exists. The history endpoints do not expose payment-record data and do not
reconstruct a missing historical payment PDF. Admission approval, preview,
and notification flows continue to generate student/course/joining documents
without financial content. Receipt PDFs and other legacy R2 objects are
preserved but are no longer available through payment receipt routes.

Migration `20261102000000_forward_historical_official_document_recovery.sql`
replaces the Version 1 historical recovery function with stricter audit-stream
validation for deployments where the original recovery migration has already
run. The payment-retirement migration also revokes this recovery RPC because
its input depends on payment audit data. Existing official-document history
and original PDFs remain available through the read-only history endpoints.

The timestamp type validation in
`20261031000005_payment_document_audit_recovery.sql` compares PostgreSQL's
canonical `format_type` output (`timestamp with time zone`) while accepting the
equivalent `timestamptz` catalog type on existing schemas. Its foreign-key
validation checks catalog relation, column, and delete-action identity rather
than relying on display-formatted constraint text.

### Student application permanent deletion

Keep the forward-only migrations
`20261102000001_safe_application_deletion.sql`,
`20261102000002_tracked_application_erasure.sql`,
`20261102000003_separate_application_and_payment_retention.sql`, and
`20261102000004_preserve_official_documents_during_erasure.sql` applied in
order. They reject unreviewed foreign-key dependencies, track retryable
erasure, preserve official-document issuance records and PDFs, and limit R2
cleanup to an application photo that is verified as exclusive and not needed
by retained document history. Storage cleanup is verified before the
transaction removes the application. Incomplete storage or database work
remains retryable; completed applications no longer appear in the active
Applications list.

Apply
`supabase/migrations/20261105000003_remove_application_archive_and_approval_gate.sql`
after the previously applied migrations. This forward-only migration removes
the archive columns, trigger, and RLS filter; permanently deletes the obsolete
policy-management RPCs without deleting the policy or audit history; and
replaces the erasure RPCs with active Admin/Super Admin checks. Staff receives
HTTP 403 and cannot start or finalize deletion. The API requires typing
`DELETE` and does not consult the retired legal/accounting or retention
approval gate.

Apply
`supabase/migrations/20261206000003_permanent_application_erasure.sql`
after the migrations above to replace the deletion RPCs. The forward-only
migration fails if it finds unreviewed foreign-key dependencies, inventories
the application photo, issued PDF versions, payment receipts, legacy admission
PDF, and all objects under that application's official-document prefix, then
validates exclusive ownership before removing any R2 objects. Its database
finalizer deletes the contact-registry row, notifications, approval-email
state, official-document email attempts and issuance history, payment and fee
records, payment audits and historical baselines, write leases, the application,
and its erasure job in one transaction. It verifies there are no remaining
application-linked rows before returning success. A storage or database
failure keeps cleanup retryable; completed erasure jobs are deleted rather
than retained.

The worker's R2 binding provides key-based `delete` and verifies that the
current object is no longer readable ([Cloudflare Workers API
reference](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)).
The repository does not expose bucket versioning, backup, or legal-hold
configuration, so those provider-side settings cannot be verified from this
migration or application code. Review the bucket configuration and any
provider-side copies separately before claiming that historical versions or
backups were purged. Emails already delivered externally cannot be recalled.
The global erasure policy and its audit history are not application-specific
and remain unchanged.

## 2.5. Super-Admin About Us Management

After reviewing the schema, apply
`supabase/migrations/20261104000000_about_us_management.sql` and
`supabase/migrations/20261105000000_about_us_r2_asset_metadata.sql`, followed by
`supabase/migrations/20261126000000_team_member_teaching_skills.sql`, to enable
the current About Us content management features. They use the existing
`admin_profiles` table, role values, and `public.is_super_admin()` checks; they
do not create another authentication or role system.

The migrations add instructor qualifications, R2 object keys, and image content
metadata to `team_members`, and create a singleton video-configuration table
with published read access. They do not create a Supabase Storage bucket or any
`storage.objects` policies. Image bytes are uploaded to the existing private
`APPLICATION_MEDIA` Cloudflare R2 bucket through authenticated Worker
endpoints. Supabase stores the R2 object key, MIME type, and byte count only; it
does not store image bytes or Supabase Storage URLs.

The instructor-card design also uses the existing
`supabase/migrations/20261126000000_team_member_teaching_skills.sql` migration,
which adds an ordered `teaching_skills` JSONB array to `team_members` with an
empty-array default. Each item stores a short display label and a supported
Lucide icon key; the existing team-member RLS policies are unchanged.

The Worker verifies the bearer token against Supabase Auth and checks the user's
active `admin_profiles.role` server-side before allowing image upload, private
preview, or deletion. Deletion is refused while the object key is referenced by
any instructor or video record. Public image requests pass through the Worker,
which checks the anonymous RLS-visible records and serves an image only when it
is linked to published content. About Us images are not stored in `PUBLIC_MEDIA`
and therefore cannot be fetched directly from `media.uptrendsenglishacademy.in`.
Application documents and About Us images share the private
`APPLICATION_MEDIA` bucket but use separate object-key prefixes. No R2
credentials are included in frontend code. The existing `APPLICATION_MEDIA`
binding in `wrangler.json` points to `uptrends-academy-media`; no production
Worker binding or deployment change is required.

For the local Express server, configure the existing server-side credentials
`CLOUDFLARE_R2_ACCOUNT_ID`, `CLOUDFLARE_R2_ACCESS_KEY_ID`, and
`CLOUDFLARE_R2_SECRET_ACCESS_KEY`, and set
`CLOUDFLARE_R2_BUCKET_NAME=uptrends-academy-media`. The Express server maps
this bucket to `APPLICATION_MEDIA` and uses a separate
`CLOUDFLARE_R2_PUBLIC_BUCKET_NAME=uptrends-academy-public` for `PUBLIC_MEDIA`.
These variables belong only in the server environment, never in `VITE_*`
variables or browser code.

The SQL is not applied by the application code. Apply all three migrations in
order only after reviewing their complete SQL. No existing records are deleted.
Then verify that a Super Admin can manage content, while Admin, Staff, and
anonymous users cannot upload, preview unpublished images, or modify About Us
records. Public visitors should see only published profiles and the published
video; without a published video configuration the page keeps its existing
default video. Older `photo_url`/`poster_url` values, if any, are left
untouched but are no longer used for managed About Us images.

## 2.6. Admin Portal role permissions

After reviewing the SQL, apply
`supabase/migrations/20261126020000_admin_portal_role_permissions.sql` to
update FAQ management access. It replaces the Super-Admin-only FAQ management
policy with `public.is_admin()`, allowing active Admin and Super Admin profiles
to manage FAQs while keeping Staff limited to the existing public, published
FAQ read policy.

The migration does not change the existing Super Admin-only policies for site
branding or other site content. Email Settings, official PDF configuration,
and private asset operations remain mediated by Super-Admin-only Worker
endpoints; the email settings table and official document settings table do not
grant direct browser-role access. The application does not apply this
migration automatically. Coordinate and apply it through the deployment's
normal Supabase migration process; do not apply it as part of a frontend or
Worker deployment without approval.

## 2.7. Admin profile RLS hardening

Apply
`supabase/migrations/20261127000000_admin_profile_rls_and_bootstrap_policy_compatibility.sql`
after the selected bootstrap and other pending migrations. It removes the
legacy broad profile-read policies and replaces them with own-profile reads for
authenticated users and full profile management for active Super Admins only.
Staff and Admin users cannot read other profiles; profile updates and deletes
cannot target the acting Super Admin's own row. The migration changes grants
only for `admin_profiles`, keeps RLS enabled, and does not alter profile or
authentication records.

The migration cannot repair a fresh migration run that has already stopped on a
duplicate policy in an earlier bootstrap file. Avoid that failure by following
the single-bootstrap setup above; do not edit or replay previously applied
bootstrap migrations. The migration is not applied automatically and must not
be applied to production without approval.

## 2.8. Gender on public submissions

After reviewing the SQL, manually apply
`supabase/migrations/20261206000004_add_gender_to_submissions.sql` after the
other pending migrations. It adds nullable, constrained Gender columns to
applications, demo-class requests, and callback requests, and updates the
official-document snapshot function so newly issued admission PDFs use the
saved application value. Existing rows remain unchanged; older PDF snapshots
without Gender continue to omit the field. The application does not apply this
migration automatically.

---

## 3. Provisioning the Super Admin (Target UID: `59bbb687-4e0d-47f7-b458-5a91955f915d`)

The migration file automatically handles provisioning for this existing Auth UID via:
```sql
INSERT INTO public.admin_profiles (id, email, full_name, role, is_active)
SELECT
  u.id,
  COALESCE(u.email, 'uptrendsinstitute@gmail.com'),
  COALESCE(u.raw_user_meta_data->>'full_name', 'Academy Super Admin'),
  'super_admin',
  true
FROM auth.users u
WHERE u.id = '59bbb687-4e0d-47f7-b458-5a91955f915d'::uuid
ON CONFLICT (id) DO UPDATE SET
  role = 'super_admin',
  is_active = true,
  updated_at = NOW();
```

If you ever need to manually assign or change super admin privileges for another auth user, run this in the Supabase SQL Editor:
```sql
INSERT INTO public.admin_profiles (id, email, full_name, role, is_active)
VALUES (
  'PASTE_AUTH_USER_UUID_HERE'::uuid,
  'user_email@domain.com',
  'Super Administrator Name',
  'super_admin',
  true
)
ON CONFLICT (id) DO UPDATE SET
  role = 'super_admin',
  is_active = true,
  updated_at = NOW();
```

---

## 4. Environment Variables Required

Configure these variables in the local root `.env` file. `server.ts` loads that file for local development, and Vite exposes only `VITE_` variables to browser code:

```bash
# Supabase (the anonymous key is public; the service-role key is server-side only)
VITE_SUPABASE_URL=https://<your-project-ref>.supabase.co
VITE_SUPABASE_ANON_KEY=eyJhbGciOi...
SUPABASE_SERVICE_ROLE_KEY=eyJhbGciOi... # Server-side only! Never expose to client.

# Resend Transactional Email (Admissions & Staff Alerts)
RESEND_API_KEY=<server-only-resend-api-key>
RESEND_FROM_EMAIL="Uptrend's English Academy <admissions@uptrendsenglishacademy.in>"
APPLICATION_NOTIFICATION_EMAIL="uptrendsinstitute@gmail.com"

# Cloudflare R2 Storage (Student Passport Photos & Media Assets)
CLOUDFLARE_R2_ACCOUNT_ID=<server-only-account-id>
CLOUDFLARE_R2_ACCESS_KEY_ID=<server-only-access-key-id>
CLOUDFLARE_R2_SECRET_ACCESS_KEY=<server-only-secret-access-key>
CLOUDFLARE_R2_BUCKET_NAME=uptrends-academy-media
CLOUDFLARE_R2_PUBLIC_URL=https://media.uptrendsenglishacademy.in

```

For Cloudflare Workers, configure `SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` as Worker variables and `SUPABASE_SERVICE_ROLE_KEY` as an encrypted Worker secret. Use encrypted secrets for R2 access and Resend credentials as well. `SUPABASE_URL` must point to the same Supabase project as the service-role key. The Worker accepts `VITE_SUPABASE_URL` as a backward-compatible runtime URL binding, but use `SUPABASE_URL` for new configuration. Worker runtime settings are separate from the Vite build environment: the browser requires `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` at build time, while the service-role key must never enter the browser bundle. Missing client Supabase settings disable admin login with a visible configuration message; missing server credentials cause protected API requests to fail closed.

---

## 5. Verification Checklist

1. **Authentication Check:**
   - Navigate to `/admin/login`.
   - Sign in with the credentials for UID `59bbb687-4e0d-47f7-b458-5a91955f915d`.
   - Confirm successful login and redirect to the Admin Portal.
   - Check the top header: badge should display `SUPER_ADMIN`.
2. **Branding & Assets Check:**
   - In the Admin Portal, open the **Site Branding & Assets** tab.
   - Verify that `favicon_url`, `footer_logo_url`, `main_logo_alt`, and `logo_alt` fields are loaded.
   - Make an edit (e.g. update tagline or logo alt text) and click **Save Branding Configurations**.
   - Verify the database updates and returns HTTP 200.
3. **Application Approval & Official PDF Flow:**
   - Submit a test application via the student portal or locate an existing submission.
   - Open **Student Applications** in the Admin Portal and click **Review**.
   - Click **Approve**.
   - Verify that status updates to `Accepted`, official PDF attachment is verified, and transactional email is recorded in the **Email Outbox & Retries** tab.
4. **Role Permissions & RLS Check:**
   - Open **Admin Roles & Access** tab (visible only to Super Admin).
   - Test changing a team member's role between Staff, Admin, and Super Admin.
   - Confirm unauthenticated requests to `/api/admin/*` receive HTTP 401.
   - Confirm Staff cannot delete applications, Admin and Super Admin can, and only Super Admin can access role management.
