import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFInvalidObject,
  PDFName,
  PDFNumber,
} from '@cantoo/pdf-lib';
import {
  DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
  containsKannadaText,
  generateOfficialPdf,
  isValidOfficialDocumentSettings,
  mergeOfficialDocumentSettings,
  type OfficialCourse,
  type OfficialDocumentSettings,
  type OfficialTermAndCondition,
} from './official-document';
import {
  legacyUploadFilenameFromMetadata,
  managedR2ObjectKeyFromMetadata,
  MAX_APPLICATION_PHOTO_BYTES,
} from './application-photo-storage';
import type { R2BucketBinding } from './worker-r2';
import { validateDemoClassRequest } from './demo-class-request';
import { validateGender } from './gender';
import { getApplicationPrimaryContact, validateApplicationCategoryFields } from './application-request';
import {
  isValidContactEmail,
  normalizeContactEmail,
  normalizeIndianMobileNumber,
} from './contact-validation';
import {
  demoClassRequestEmailDetails,
  renderBrandedEmail,
  resolvePublicEmailImageUrl,
  submittedFormDetails,
  type EmailBranding,
  type EmailContent,
} from './email-template';
import {
  applyEmailTemplate,
  DEFAULT_EMAIL_SETTINGS,
  normalizeEmailSettings,
  type EmailSettings,
  type EmailTemplateKey,
} from './email-settings';
import { isAudienceTag } from './audience-tags';
import {
  getJoiningInformationErrors,
  isValidJoiningInformation,
  isValidJoiningInformationDraft,
  type JoiningInformationSettings,
} from './joining-information';
import { ADMIN_PASSWORD_RECOVERY_URL } from './password-recovery';

interface Env {
  SUPABASE_URL?: string;
  VITE_SUPABASE_URL?: string;
  VITE_SUPABASE_ANON_KEY?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  APPLICATION_MEDIA?: R2BucketBinding;
  PUBLIC_MEDIA?: R2BucketBinding;
  CLOUDFLARE_R2_PUBLIC_URL?: string;
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
  APPLICATION_NOTIFICATION_EMAIL?: string;
  ASSETS?: { fetch: typeof fetch };
}

interface AdminProfile {
  id: string;
  full_name: string;
  role: 'staff' | 'admin' | 'super_admin';
  is_active: boolean;
}

interface ImagePayload {
  bytes: Uint8Array;
  mime: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/x-icon';
}

const MAX_JSON_BYTES = 15 * 1024 * 1024;
const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const MAX_BRANDING_LOGO_HERO_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_PASSPORT_BYTES = MAX_APPLICATION_PHOTO_BYTES;
const ROLE_RANK: Record<string, number> = { staff: 1, admin: 2, super_admin: 3 };
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ABOUT_US_OBJECT_KEY_PATTERN = /^about-us\/(?:instructors|video-posters)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp)$/i;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  });

const errorResponse = (error: string, status: number, headers: Record<string, string> = {}) =>
  json({ error }, status, headers);

const loadKannadaFonts = async (
  env: Env,
): Promise<{ regular: Uint8Array; bold: Uint8Array }> => {
  const assetBinding = env.ASSETS;
  if (!assetBinding) throw new Error('The static asset binding is unavailable for Kannada PDF fonts.');
  const [regularResponse, boldResponse] = await Promise.all([
    assetBinding.fetch(new Request('https://assets.local/assets/fonts/NotoSansKannada-Regular.ttf')),
    assetBinding.fetch(new Request('https://assets.local/assets/fonts/NotoSansKannada-Bold.ttf')),
  ]);
  if (!regularResponse.ok || !boldResponse.ok) {
    throw new Error('The bundled Noto Sans Kannada font assets could not be loaded.');
  }
  const [regular, bold] = await Promise.all([
    regularResponse.arrayBuffer(),
    boldResponse.arrayBuffer(),
  ]);
  return {
    regular: new Uint8Array(regular),
    bold: new Uint8Array(bold),
  };
};

const getSupabaseUrl = (env: Env): string => env.SUPABASE_URL || env.VITE_SUPABASE_URL || '';

const logBindingPresence = (env: Env): void => {
  console.info(JSON.stringify({
    event: 'worker_binding_presence',
    bindings: {
      SUPABASE_URL: Boolean(env.SUPABASE_URL),
      VITE_SUPABASE_URL: Boolean(env.VITE_SUPABASE_URL),
      VITE_SUPABASE_ANON_KEY: Boolean(env.VITE_SUPABASE_ANON_KEY),
      SUPABASE_SERVICE_ROLE_KEY: Boolean(env.SUPABASE_SERVICE_ROLE_KEY),
      RESEND_API_KEY: Boolean(env.RESEND_API_KEY?.trim()),
      RESEND_FROM_EMAIL: Boolean(env.RESEND_FROM_EMAIL),
      APPLICATION_MEDIA: Boolean(env.APPLICATION_MEDIA),
      PUBLIC_MEDIA: Boolean(env.PUBLIC_MEDIA),
      CLOUDFLARE_R2_PUBLIC_URL: Boolean(env.CLOUDFLARE_R2_PUBLIC_URL),
      ASSETS: Boolean(env.ASSETS),
    },
  }));
};

const logApiDiagnostic = (
  operation: string,
  errorCategory: string,
  bindingNames?: string[],
  bindingIssue: 'missing' | 'invalid' = 'missing',
): void => {
  console.error(JSON.stringify({
    event: 'api_diagnostic',
    operation,
    error_category: errorCategory,
    ...(bindingNames
      ? { [bindingIssue === 'missing' ? 'missing_bindings' : 'invalid_bindings']: bindingNames }
      : {}),
  }));
};

const getSupabaseClient = (
  env: Env,
  privileged = false,
  operation = 'supabase.request',
): SupabaseClient | null => {
  const url = getSupabaseUrl(env);
  const key = privileged ? env.SUPABASE_SERVICE_ROLE_KEY || '' : env.VITE_SUPABASE_ANON_KEY || '';
  const missingBindings: string[] = [];
  if (!url) {
    missingBindings.push('SUPABASE_URL', 'VITE_SUPABASE_URL');
  }
  if (!key) {
    missingBindings.push(privileged ? 'SUPABASE_SERVICE_ROLE_KEY' : 'VITE_SUPABASE_ANON_KEY');
  }
  if (missingBindings.length) {
    logApiDiagnostic(operation, 'missing_configuration', missingBindings);
    return null;
  }

  try {
    return createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  } catch {
    logApiDiagnostic(operation, 'invalid_configuration');
    return null;
  }
};

interface IntegrationHealth {
  configured: boolean;
  connected: boolean;
  error_category?: string | null;
}

const supabaseErrorCategory = (error: unknown): string => {
  const details = error as { code?: unknown; message?: unknown };
  const code = typeof details.code === 'string' ? details.code : '';
  const message = typeof details.message === 'string' ? details.message : '';
  if (code === '42501') return 'permission_denied';
  if (code === 'PGRST301' || /invalid (api )?key|invalid jwt/i.test(message)) return 'authentication_failed';
  if (code === '42P01' || code === 'PGRST205') return 'schema_mismatch';
  return 'database_query_failed';
};

const logDemoClassInsertFailure = (error: unknown, saved: unknown): void => {
  const details = error && typeof error === 'object'
    ? error as { code?: unknown; column?: unknown; constraint?: unknown; message?: unknown }
    : {};
  const rawCode = typeof details.code === 'string' ? details.code : '';
  const errorCode = /^[A-Z0-9]{1,16}$/.test(rawCode) ? rawCode : null;
  const message = typeof details.message === 'string' ? details.message : '';
  const identifierFrom = (value: unknown, kind: 'column' | 'constraint'): string | undefined => {
    const candidate = typeof value === 'string'
      ? value
      : message.match(new RegExp(`${kind} ["']([A-Za-z_][A-Za-z0-9_$]{0,62})["']`, 'i'))?.[1];
    return candidate && /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/.test(candidate)
      ? candidate
      : undefined;
  };
  const constraint = identifierFrom(details.constraint, 'constraint');
  const column = identifierFrom(details.column, 'column');
  let errorCategory = 'database_error';
  if (!error) {
    errorCategory = 'missing_inserted_row';
  } else if (errorCode === '42501') {
    errorCategory = 'permission_denied';
  } else if (errorCode === '23502') {
    errorCategory = 'not_null_violation';
  } else if (errorCode === '23503') {
    errorCategory = 'foreign_key_violation';
  } else if (errorCode === '23505') {
    errorCategory = 'unique_violation';
  } else if (errorCode === '23514') {
    errorCategory = 'check_violation';
  } else if (errorCode === 'PGRST116') {
    errorCategory = 'no_rows_returned';
  } else if (errorCode?.startsWith('23')) {
    errorCategory = 'integrity_constraint_violation';
  } else if (errorCode?.startsWith('22')) {
    errorCategory = 'invalid_data';
  } else if (errorCode?.startsWith('42')) {
    errorCategory = 'schema_or_query_error';
  } else if (errorCode?.startsWith('PGRST')) {
    errorCategory = 'postgrest_error';
  }

  console.error(JSON.stringify({
    event: 'demo_class_request_insert_failed',
    operation: 'demo_class_requests.submit',
    error_code: errorCode,
    error_category: errorCategory,
    ...(constraint ? { constraint } : {}),
    ...(column ? { column } : {}),
    insert_error: Boolean(error),
    missing_inserted_row: !saved,
  }));
};

const logCallbackInsertFailure = (error: unknown, saved: unknown): void => {
  const details = error && typeof error === 'object'
    ? error as { code?: unknown; column?: unknown; constraint?: unknown; message?: unknown }
    : {};
  const rawCode = typeof details.code === 'string' ? details.code : '';
  const errorCode = /^[A-Z0-9]{1,16}$/.test(rawCode) ? rawCode : null;
  const message = typeof details.message === 'string' ? details.message : '';
  const identifierFrom = (value: unknown, kind: 'column' | 'constraint'): string | undefined => {
    const candidate = typeof value === 'string'
      ? value
      : message.match(new RegExp(`${kind} ["']([A-Za-z_][A-Za-z0-9_$]{0,62})["']`, 'i'))?.[1];
    return candidate && /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/.test(candidate)
      ? candidate
      : undefined;
  };
  const constraint = identifierFrom(details.constraint, 'constraint');
  const column = identifierFrom(details.column, 'column');
  let errorCategory = 'database_error';
  if (!error) {
    errorCategory = 'missing_inserted_row';
  } else if (errorCode === '42501') {
    errorCategory = 'permission_denied';
  } else if (errorCode === '23502') {
    errorCategory = 'not_null_violation';
  } else if (errorCode === '23503') {
    errorCategory = 'foreign_key_violation';
  } else if (errorCode === '23505') {
    errorCategory = 'unique_violation';
  } else if (errorCode === '23514') {
    errorCategory = 'check_violation';
  } else if (errorCode === 'PGRST116') {
    errorCategory = 'no_rows_returned';
  } else if (errorCode?.startsWith('23')) {
    errorCategory = 'integrity_constraint_violation';
  } else if (errorCode?.startsWith('22')) {
    errorCategory = 'invalid_data';
  } else if (errorCode?.startsWith('42')) {
    errorCategory = 'schema_or_query_error';
  } else if (errorCode?.startsWith('PGRST')) {
    errorCategory = 'postgrest_error';
  }

  console.error(JSON.stringify({
    event: 'callback_request_insert_failed',
    operation: 'callbacks.submit',
    error_code: errorCode,
    error_category: errorCategory,
    ...(constraint ? { constraint } : {}),
    ...(column ? { column } : {}),
    insert_error: Boolean(error),
    missing_inserted_row: !saved,
  }));
};

const checkSupabaseHealth = async (env: Env): Promise<IntegrationHealth> => {
  const configured = Boolean(getSupabaseUrl(env) && env.SUPABASE_SERVICE_ROLE_KEY);
  const client = getSupabaseClient(env, true, 'system_status.supabase');
  if (!client) return { configured, connected: false, error_category: configured ? 'invalid_configuration' : 'missing_configuration' };
  try {
    const { error } = await client.from('site_branding').select('id').limit(1).abortSignal(AbortSignal.timeout(5000));
    if (error) return { configured: true, connected: false, error_category: supabaseErrorCategory(error) };
    return { configured: true, connected: true, error_category: null };
  } catch (error) {
    return {
      configured: true,
      connected: false,
      error_category: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'service_unreachable',
    };
  }
};

const checkResendHealth = async (env: Env): Promise<IntegrationHealth> => {
  const apiKey = env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    logApiDiagnostic('system_status.resend', 'missing_configuration', ['RESEND_API_KEY']);
    return { configured: false, connected: false, error_category: 'missing_configuration' };
  }
  try {
    const response = await fetch('https://api.resend.com/domains', {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) return { configured: true, connected: true, error_category: null };
    return {
      configured: true,
      connected: false,
      error_category: response.status === 401 ? 'authentication_failed' : response.status === 403 ? 'permission_denied' : 'service_error',
    };
  } catch (error) {
    return {
      configured: true,
      connected: false,
      error_category: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'service_unreachable',
    };
  }
};

const checkR2Health = async (env: Env): Promise<IntegrationHealth> => {
  let publicUrlIsValid = false;
  try {
    publicUrlIsValid = new URL(env.CLOUDFLARE_R2_PUBLIC_URL || '').protocol === 'https:';
  } catch {
    publicUrlIsValid = false;
  }
  if (!env.APPLICATION_MEDIA || !env.PUBLIC_MEDIA || !publicUrlIsValid) {
    const missingBindings = [
      ...(!env.APPLICATION_MEDIA ? ['APPLICATION_MEDIA'] : []),
      ...(!env.PUBLIC_MEDIA ? ['PUBLIC_MEDIA'] : []),
      ...(!env.CLOUDFLARE_R2_PUBLIC_URL ? ['CLOUDFLARE_R2_PUBLIC_URL'] : []),
    ];
    const invalidBindings = [
      ...(env.CLOUDFLARE_R2_PUBLIC_URL && !publicUrlIsValid ? ['CLOUDFLARE_R2_PUBLIC_URL'] : []),
    ];
    logApiDiagnostic(
      'system_status.r2_storage',
      'missing_or_invalid_configuration',
      missingBindings.length ? missingBindings : invalidBindings.length ? invalidBindings : undefined,
      missingBindings.length ? 'missing' : 'invalid',
    );
    return { configured: false, connected: false, error_category: 'missing_or_invalid_configuration' };
  }
  try {
    await Promise.all([
      env.APPLICATION_MEDIA.list({ limit: 1 }),
      env.PUBLIC_MEDIA.list({ limit: 1 }),
    ]);
    return { configured: true, connected: true, error_category: null };
  } catch {
    return {
      configured: true,
      connected: false,
      error_category: 'storage_unreachable',
    };
  }
};

const getBearerToken = (request: Request): string | null => {
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') || '');
  return match?.[1]?.trim() || null;
};

const requireAdmin = async (
  request: Request,
  env: Env,
  minimumRole: AdminProfile['role'] = 'staff',
): Promise<{ profile: AdminProfile; supabase: SupabaseClient } | Response> => {
  const supabase = getSupabaseClient(env, true, 'admin.authentication');
  if (!supabase) return errorResponse('Admin APIs are unavailable because Supabase service credentials are not configured.', 503);

  const token = getBearerToken(request);
  if (!token) return errorResponse('Unauthorized: Session Bearer token required.', 401);

  try {
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    if (authError || !user) return errorResponse('Unauthorized: Invalid or expired authentication session.', 401);

    const { data: profile, error: profileError } = await supabase
      .from('admin_profiles')
      .select('id, full_name, role, is_active')
      .eq('id', user.id)
      .maybeSingle();

    if (profileError) return errorResponse(`Unable to verify admin profile: ${profileError.message}`, 500);
    if (!profile) return errorResponse('Forbidden: No authorized admin profile linked to this user.', 403);
    if (!profile.is_active) return errorResponse('Forbidden: This admin account has been deactivated.', 403);
    if ((ROLE_RANK[profile.role] || 0) < ROLE_RANK[minimumRole]) {
      return errorResponse(`Forbidden: This operation requires '${minimumRole}' role privileges.`, 403);
    }

    return { profile: profile as AdminProfile, supabase };
  } catch (error) {
    return errorResponse(`Authentication verification error: ${messageOf(error)}`, 500);
  }
};

const messageOf = (error: unknown): string => error instanceof Error ? error.message : 'Unexpected server error.';

const safeSupabaseErrorField = (value: unknown): string | null => {
  if (typeof value !== 'string' || !value) return null;
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(?:sb_secret|sb_publishable)_[A-Za-z0-9_-]+\b/gi, '[REDACTED_KEY]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[REDACTED_EMAIL]')
    .replace(/(?<![A-Za-z0-9])\+?\d[\d\s().-]{7,}\d(?![A-Za-z0-9])/g, '[REDACTED_PHONE]')
    .slice(0, 1000);
};

const officialTermsRpcDiagnostic = (error: unknown) => {
  const details = error && typeof error === 'object'
    ? error as { code?: unknown; message?: unknown; details?: unknown; hint?: unknown }
    : {};
  const code = typeof details.code === 'string' && /^[A-Z0-9]{1,16}$/.test(details.code)
    ? details.code
    : null;
  return {
    operation: 'official_document.terms.save',
    error_code: code,
    error_message: safeSupabaseErrorField(details.message),
    error_details: safeSupabaseErrorField(details.details),
    error_hint: safeSupabaseErrorField(details.hint),
  };
};

const parseJson = async (request: Request): Promise<Record<string, unknown> | Response> => {
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > MAX_JSON_BYTES) return errorResponse('Request body exceeds the 15 MB limit.', 413);

  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_JSON_BYTES) return errorResponse('Request body exceeds the 15 MB limit.', 413);
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return errorResponse('A JSON object request body is required.', 400);
    return parsed as Record<string, unknown>;
  } catch {
    return errorResponse('Request body must contain valid JSON.', 400);
  }
};

const requiredString = (value: unknown, field: string, maxLength = 2000): string | Response => {
  if (typeof value !== 'string' || !value.trim()) return errorResponse(`${field} is required.`, 400);
  const result = value.trim();
  if (result.length > maxLength) return errorResponse(`${field} must be ${maxLength} characters or fewer.`, 400);
  return result;
};

const officialEmailSendRequestId = (request: Request, body: Record<string, unknown>): string | Response => {
  const bodyRequestId = body.send_request_id;
  const headerRequestId = request.headers.get('Idempotency-Key');
  if (bodyRequestId !== undefined && headerRequestId && bodyRequestId !== headerRequestId) {
    return errorResponse('Send request ID must match the Idempotency-Key header.', 400);
  }
  const requestId = requiredString(bodyRequestId ?? headerRequestId, 'Send request ID', 64);
  if (isResponse(requestId)) return requestId;
  if (!validId(requestId)) return errorResponse('Send request ID must be a valid UUID.', 400);
  return requestId;
};

const optionalString = (value: unknown, field: string, maxLength = 5000): string | null | Response => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return errorResponse(`${field} must be a string.`, 400);
  const result = value.trim();
  return result.length > maxLength ? errorResponse(`${field} must be ${maxLength} characters or fewer.`, 400) : result || null;
};

const isResponse = (value: unknown): value is Response => value instanceof Response;

const isAboutUsObjectKey = (value: unknown): value is string =>
  typeof value === 'string' && ABOUT_US_OBJECT_KEY_PATTERN.test(value);

const readAboutUsAsset = async (
  env: Env,
  objectKey: string,
  isPublic: boolean,
): Promise<Response> => {
  const bucket = env.APPLICATION_MEDIA;
  if (!bucket?.get) return errorResponse('Private application R2 storage is not configured.', 503);

  if (isPublic) {
    const supabase = getSupabaseClient(env, false, 'public.about_us_asset.read');
    if (!supabase) return errorResponse('Supabase is not configured.', 503);
    const isInstructorPhoto = objectKey.startsWith('about-us/instructors/');
    const { data, error } = isInstructorPhoto
      ? await supabase
        .from('team_members')
        .select('id')
        .eq('photo_object_key', objectKey)
        .eq('is_published', true)
        .limit(1)
        .maybeSingle()
      : await supabase
        .from('about_us_video_configurations')
        .select('id')
        .eq('poster_object_key', objectKey)
        .eq('is_published', true)
        .limit(1)
        .maybeSingle();
    if (error) return errorResponse('Unable to verify published About Us image access.', 500);
    if (!data) return errorResponse('Image not found.', 404);
  }

  try {
    const object = await bucket.get(objectKey);
    if (!object?.body) return errorResponse('Image not found.', 404);
    const contentType = object.httpMetadata?.contentType;
    if (!contentType || !['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
      return errorResponse('Stored image has invalid content metadata.', 500);
    }
    return new Response(object.body, {
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    console.error('Unable to read About Us image from R2.', {
      operation: isPublic ? 'public.about_us_asset.read' : 'admin.about_us_asset.preview',
      error_category: 'r2_read_failed',
    });
    return errorResponse('Unable to read the image from R2.', 502);
  }
};

const uploadAboutUsAsset = async (request: Request, env: Env): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;
  const bucket = env.APPLICATION_MEDIA;
  if (!bucket) return errorResponse('Private application R2 storage is not configured.', 503);

  const body = await parseJson(request);
  if (isResponse(body)) return body;
  if (body.asset_type !== 'instructor' && body.asset_type !== 'poster') {
    return errorResponse('Asset type must be instructor or poster.', 400);
  }
  const image = decodeImage(body.image_file_base64, MAX_MEDIA_BYTES);
  if (isResponse(image)) return image;

  const folder = body.asset_type === 'instructor' ? 'instructors' : 'video-posters';
  const extension = image.mime === 'image/png' ? 'png' : image.mime === 'image/webp' ? 'webp' : 'jpg';
  const objectKey = `about-us/${folder}/${crypto.randomUUID()}.${extension}`;
  try {
    await bucket.put(objectKey, image.bytes, { httpMetadata: { contentType: image.mime } });
  } catch {
    return errorResponse('R2 image upload failed.', 502);
  }
  return json({ object_key: objectKey, content_type: image.mime, size_bytes: image.bytes.byteLength });
};

const deleteAboutUsAsset = async (env: Env, supabase: SupabaseClient, objectKey: string): Promise<Response> => {
  const [instructorReference, videoReference] = await Promise.all([
    supabase.from('team_members').select('id').eq('photo_object_key', objectKey).limit(1),
    supabase.from('about_us_video_configurations').select('id').eq('poster_object_key', objectKey).limit(1),
  ]);
  if (instructorReference.error || videoReference.error) {
    return errorResponse('Unable to verify whether the image is still in use.', 500);
  }
  if ((instructorReference.data?.length || 0) > 0 || (videoReference.data?.length || 0) > 0) {
    return errorResponse('The image is still referenced by About Us content.', 409);
  }

  const bucket = env.APPLICATION_MEDIA;
  if (!bucket) return errorResponse('Private application R2 storage is not configured.', 503);
  try {
    await bucket.delete(objectKey);
    return json({ success: true });
  } catch {
    return errorResponse('R2 image deletion failed.', 502);
  }
};

const withApplicationErasureWriteLease = async <T>(
  supabase: SupabaseClient,
  applicationId: string,
  operation: () => Promise<T>,
): Promise<T | Response> => {
  const { data: leaseId, error: leaseError } = await supabase.rpc(
    'acquire_application_erasure_write_lease',
    { p_application_id: applicationId },
  );
  if (leaseError || typeof leaseId !== 'string') {
    if (leaseError?.message.includes('application_erasure_in_progress')) {
      return errorResponse('Application deletion is in progress; this operation is blocked.', 409);
    }
    if (leaseError?.message.includes('application_not_found')) {
      return errorResponse('Application not found.', 404);
    }
    return errorResponse('Unable to reserve the application for this document operation.', 503);
  }

  let result!: T;
  let operationError: unknown;
  try {
    result = await operation();
  } catch (error) {
    operationError = error;
  }

  const { error: releaseError } = await supabase.rpc(
    'release_application_erasure_write_lease',
    { p_lease_id: leaseId },
  );
  if (releaseError) {
    console.error('Unable to release an application document write lease.', {
      operation: 'application_erasure.write_lease.release',
      error_code: releaseError.code || 'database_query_failed',
    });
    if (operationError) throw operationError;
    return errorResponse(
      'The document operation completed, but its storage lease could not be released. Retry after the lease expires.',
      503,
    );
  }
  if (operationError) throw operationError;
  return result;
};
const validEmail = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 320;
const validId = (value: string) => UUID_PATTERN.test(value);

const contactAcknowledgement = () => json({
  success: true,
  message: 'We received your request. If it can be processed, the academy will contact you.',
}, 202);

const decodeImage = (
  value: unknown,
  maxBytes: number,
  allowIcon = false,
): ImagePayload | Response => {
  if (typeof value !== 'string') return errorResponse('An image data URL is required.', 400);
  const allowedTypes = allowIcon
    ? 'jpeg|png|webp|x-icon|vnd\\.microsoft\\.icon'
    : 'jpeg|png|webp';
  const match = new RegExp(
    `^data:(image/(?:${allowedTypes}));base64,([A-Za-z0-9+/]+={0,2})$`,
    'i',
  ).exec(value);
  if (!match) return errorResponse('Invalid image upload. Please use a supported image file.', 400);

  try {
    const binary = atob(match[2]);
    if (!binary.length) return errorResponse('The uploaded image is empty.', 400);
    if (binary.length > maxBytes) {
      const size = maxBytes === MAX_PASSPORT_BYTES ? `${(binary.length / 1024).toFixed(1)} KB` : `${(binary.length / (1024 * 1024)).toFixed(1)} MB`;
      return errorResponse(maxBytes === MAX_PASSPORT_BYTES
        ? `Passport photograph exceeds 300 KB limit (${size}). Please compress or choose a smaller image.`
        : maxBytes === MAX_BRANDING_LOGO_HERO_IMAGE_BYTES
          ? `Branding images must be ${maxBytes / (1024 * 1024)} MB or smaller.`
          : 'Photo upload exceeds 5 MB limit.', 400);
    }

    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const detectedMime = match[1].toLowerCase();
    const mime: ImagePayload['mime'] =
      detectedMime === 'image/x-icon' || detectedMime === 'image/vnd.microsoft.icon'
        ? 'image/x-icon'
        : detectedMime as ImagePayload['mime'];
    const signatureIsValid = mime === 'image/jpeg'
      ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9
      : mime === 'image/png'
        ? bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
        : mime === 'image/x-icon'
          ? bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0
          : new TextDecoder().decode(bytes.slice(0, 4)) === 'RIFF' && new TextDecoder().decode(bytes.slice(8, 12)) === 'WEBP';
    if (!signatureIsValid) return errorResponse('Image contents do not match the declared file type.', 400);
    return { bytes, mime };
  } catch {
    return errorResponse('The image data is not valid base64.', 400);
  }
};

const bucketForPrefix = (
  env: Env,
  prefix: 'applications' | 'branding' | 'demo-class-requests' | 'email-assets' | 'media' | 'programs' | 'official-document-assets' | 'official-documents',
): R2BucketBinding | undefined =>
  prefix === 'applications' ||
  prefix === 'demo-class-requests' ||
  prefix === 'official-document-assets' ||
  prefix === 'official-documents'
    ? env.APPLICATION_MEDIA
    : env.PUBLIC_MEDIA;

function uploadToR2(env: Env, image: ImagePayload, prefix: 'applications'): Promise<{ key: string } | Response>;
function uploadToR2(env: Env, image: ImagePayload, prefix: 'demo-class-requests'): Promise<{ key: string } | Response>;
function uploadToR2(env: Env, image: ImagePayload, prefix: 'official-document-assets'): Promise<{ key: string } | Response>;
function uploadToR2(env: Env, image: ImagePayload, prefix: 'branding' | 'email-assets' | 'media' | 'programs'): Promise<{ key: string; url: string } | Response>;
async function uploadToR2(
  env: Env,
  image: ImagePayload,
  prefix: 'applications' | 'branding' | 'demo-class-requests' | 'email-assets' | 'media' | 'programs' | 'official-document-assets',
): Promise<{ key: string; url?: string } | Response> {
  const bucket = bucketForPrefix(env, prefix);
  const publicUrl = env.CLOUDFLARE_R2_PUBLIC_URL?.replace(/\/+$/, '');
  const isPrivatePrefix = prefix === 'applications' ||
    prefix === 'demo-class-requests' ||
    prefix === 'official-document-assets';

  if (!bucket) {
    return errorResponse(isPrivatePrefix
      ? 'Private application photo storage is not configured.'
      : 'Public R2 media storage is not configured.', 503);
  }

  if (
    !isPrivatePrefix &&
    (!publicUrl || !URL.canParse(publicUrl) || new URL(publicUrl).protocol !== 'https:')
  ) {
    return errorResponse('A valid HTTPS R2 public URL is not configured, so uploaded images cannot be served.', 503);
  }

  const extension = image.mime === 'image/png'
  ? 'png'
  : image.mime === 'image/webp'
    ? 'webp'
    : image.mime === 'image/x-icon'
      ? 'ico'
      : 'jpg';
  const key = `${prefix}/${crypto.randomUUID()}.${extension}`;

  try {
    await bucket.put(key, image.bytes, { httpMetadata: { contentType: image.mime } });
    return isPrivatePrefix
      ? { key }
      : { key, url: `${publicUrl}/${key}` };
  } catch (error) {
    return errorResponse(`R2 upload failed: ${messageOf(error)}`, 502);
  }
}

const deleteFromR2 = async (
  env: Env,
  key: string,
  prefix: 'applications' | 'branding' | 'demo-class-requests' | 'email-assets' | 'media' | 'programs' | 'official-document-assets' | 'official-documents',
): Promise<void> => {
  const validPrivateKey = prefix === 'official-document-assets'
    ? /^official-document-assets\/[0-9a-f-]+\.(?:jpg|png|webp)$/i.test(key)
    : prefix === 'official-documents'
      ? /^official-documents\/[0-9a-f-]+\.pdf$/i.test(key)
      : prefix === 'demo-class-requests'
        ? /^demo-class-requests\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/i.test(key)
        : false;
  const validExistingKey = prefix !== 'official-document-assets' &&
    prefix !== 'official-documents' &&
    managedR2ObjectKeyFromMetadata(key, undefined, prefix) === key;
  if (!validPrivateKey && !validExistingKey) {
    throw new Error('R2 object key is invalid.');
  }
  const bucket = bucketForPrefix(env, prefix);
  if (!bucket) throw new Error('R2 storage is not configured.');
  await bucket.delete(key);
};

const objectKeyFromMetadata = (
  env: Env,
  value: unknown,
  expectedPrefix: 'applications' | 'branding' | 'media' | 'programs',
): string | null => {
  return managedR2ObjectKeyFromMetadata(value, env.CLOUDFLARE_R2_PUBLIC_URL, expectedPrefix);
};

const extractYouTubeVideoId = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const input = value.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(input)) return input;

  try {
    const url = new URL(input);
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0];
      return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (!['youtube.com', 'm.youtube.com', 'youtube-nocookie.com'].includes(host)) return null;
    const segments = url.pathname.split('/').filter(Boolean);
    const id = url.pathname === '/watch'
      ? url.searchParams.get('v')
      : ['embed', 'shorts', 'live', 'v'].includes(segments[0] || '') ? segments[1] : null;
    return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  } catch {
    return null;
  }
};

const safeYouTube = (value: unknown): { url: string; id: string } | null => {
  const id = extractYouTubeVideoId(value);
  return id ? { url: `https://www.youtube.com/watch?v=${id}`, id } : null;
};

interface EmailAttachment {
  filename: string;
  content: string;
}

interface ApprovalEmail {
  to: string;
  subject: string;
  content: EmailContent;
  attachments: EmailAttachment[];
}

const buildApprovalEmail = (
  snapshotValue: unknown,
  pdfBytes: Uint8Array,
): ApprovalEmail | Response => {
  if (!snapshotValue || typeof snapshotValue !== 'object' || Array.isArray(snapshotValue)) {
    return errorResponse('The saved official document snapshot is invalid.', 500);
  }
  const snapshot = snapshotValue as Record<string, unknown>;
  const application = snapshot.application;
  if (!application || typeof application !== 'object' || Array.isArray(application)) {
    return errorResponse('The saved official document snapshot is missing student details.', 500);
  }
  const student = application as Record<string, unknown>;
  if (typeof student.email !== 'string' || !student.email.trim() ||
    typeof student.student_name !== 'string' || !student.student_name.trim() ||
    typeof student.program_name !== 'string' || !student.program_name.trim() ||
    typeof student.application_reference !== 'string' || !student.application_reference.trim() ||
    typeof student.student_id !== 'string' || !student.student_id.trim()) {
    return errorResponse('The saved official document snapshot is missing required approval email details.', 500);
  }
  const savedJoiningInformation = snapshot.joining_information;
  const joiningInformation = savedJoiningInformation && typeof savedJoiningInformation === 'object' &&
    !Array.isArray(savedJoiningInformation)
    ? savedJoiningInformation as Record<string, unknown>
    : null;

  return {
    to: student.email,
    subject: "Congratulations! Your Application Has Been Approved — Uptrend's English Academy",
    content: {
      title: 'Application Approved',
      greeting: student.student_name,
      paragraphs: [
        `Your application to Uptrend's English Academy for ${student.program_name} has been approved.`,
        'Please find your official admission approval document attached.',
      ],
      status: 'Approved',
      actionMessage: 'Please keep the attached admission document for your records and follow the joining instructions.',
      referenceNumber: student.application_reference,
      details: [
        { label: 'Student ID', value: student.student_id },
        { label: 'Program', value: student.program_name },
        { label: 'Gender', value: typeof student.gender === 'string' && student.gender ? student.gender : 'Not provided' },
      ],
      ...(joiningInformation ? {
        joiningInformation: {
          joiningDate: typeof joiningInformation.joiningDate === 'string' ? joiningInformation.joiningDate : '',
          classSchedule: typeof joiningInformation.classSchedule === 'string' ? joiningInformation.classSchedule : '',
          classTimings: typeof joiningInformation.classTimings === 'string' ? joiningInformation.classTimings : '',
        },
      } : {}),
    },
    attachments: [{
      filename: `Official_Document_${student.application_reference.replace(/[^A-Za-z0-9_-]/g, '_')}.pdf`,
      content: toBase64(pdfBytes),
    }],
  };
};

const toBase64 = (bytes: Uint8Array): string => {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
};

interface EmailSettingsRead {
  settings: EmailSettings;
  updated_at: string | null;
  updated_by: string | null;
  persisted: boolean;
  issue?: string;
}

const readEmailSettings = async (supabase: SupabaseClient): Promise<EmailSettingsRead> => {
  try {
    const { data, error } = await supabase
      .from('email_template_settings')
      .select('settings,updated_at,updated_by')
      .eq('setting_key', 'default')
      .maybeSingle();
    if (error) {
      return {
        settings: DEFAULT_EMAIL_SETTINGS,
        updated_at: null,
        updated_by: null,
        persisted: false,
        issue: error.code || 'database_query_failed',
      };
    }
    if (!data) {
      return { settings: DEFAULT_EMAIL_SETTINGS, updated_at: null, updated_by: null, persisted: false };
    }
    const settings = normalizeEmailSettings(data.settings);
    if (!settings) {
      return {
        settings: DEFAULT_EMAIL_SETTINGS,
        updated_at: data.updated_at || null,
        updated_by: data.updated_by || null,
        persisted: false,
        issue: 'invalid_saved_settings',
      };
    }
    return {
      settings,
      updated_at: data.updated_at || null,
      updated_by: data.updated_by || null,
      persisted: true,
    };
  } catch {
    return {
      settings: DEFAULT_EMAIL_SETTINGS,
      updated_at: null,
      updated_by: null,
      persisted: false,
      issue: 'settings_read_failed',
    };
  }
};

const sendEmail = async (
  env: Env,
  message: {
    to: string;
    subject: string;
    content: EmailContent;
    templateKey?: EmailTemplateKey;
    attachments?: EmailAttachment[];
    idempotencyKey?: string;
  },
): Promise<{ success: boolean; error?: string; provider_message_id: string | null }> => {
  const apiKey = env.RESEND_API_KEY?.trim();
  if (!apiKey) return { success: false, error: 'RESEND_API_KEY is not configured.', provider_message_id: null };

  try {
    const brandingClient = getSupabaseClient(env, true, 'email.branding.read');
    let branding: EmailBranding = { publicAssetBaseUrl: env.CLOUDFLARE_R2_PUBLIC_URL };
    let emailSettings = DEFAULT_EMAIL_SETTINGS;
    let emailSettingsPersisted = false;
    let siteBranding: Record<string, unknown> | null = null;
    if (brandingClient) {
      try {
        const { data, error } = await brandingClient
          .from('site_branding')
          .select('academy_name,logo_url,primary_green,primary_orange')
          .limit(1)
          .maybeSingle();
        if (error) {
          console.error('Email branding could not be loaded; using the academy name fallback.', {
            operation: 'email.branding.read',
            error_code: error.code || 'database_query_failed',
          });
        } else if (data) {
          siteBranding = data;
        }
      } catch (error) {
        console.error('Email branding could not be loaded; using the academy name fallback.', {
          operation: 'email.branding.read',
          error: messageOf(error),
        });
      }
      const emailSettingsResult = await readEmailSettings(brandingClient);
      emailSettings = emailSettingsResult.settings;
      emailSettingsPersisted = emailSettingsResult.persisted;
      if (emailSettingsResult.issue) {
        console.error('Email template settings could not be loaded; using the last-known default design.', {
          operation: 'email.settings.read',
          error_code: emailSettingsResult.issue,
        });
      }
    }
    const effectiveEmailSettings = !emailSettingsPersisted && typeof siteBranding?.academy_name === 'string'
      ? {
          ...emailSettings,
          branding: { ...emailSettings.branding, academyName: siteBranding.academy_name },
        }
      : emailSettings;
    const configured = effectiveEmailSettings.branding;
    branding = {
      academyName: emailSettingsPersisted
        ? configured.academyName
        : siteBranding?.academy_name || configured.academyName,
      logoUrl: configured.logoUrl || siteBranding?.logo_url,
      primaryGreen: siteBranding?.primary_green,
      primaryOrange: configured.accentColor,
      headerText: configured.headerText,
      academyTagline: configured.academyTagline,
      headerBackgroundColor: configured.headerBackgroundColor,
      headerTextColor: configured.headerTextColor,
      footerBackgroundColor: configured.footerBackgroundColor,
      footerTextColor: configured.footerTextColor,
      accentColor: configured.accentColor,
      footerTagline: configured.footerTagline,
      address: configured.address,
      phone: configured.phone,
      email: configured.email,
      website: configured.website,
      copyright: configured.copyright,
      disclaimer: configured.disclaimer,
      headerPhotoUrl: configured.headerPhotoKey,
      publicAssetBaseUrl: env.CLOUDFLARE_R2_PUBLIC_URL,
    };
    message = {
      ...message,
      content: message.templateKey
        ? applyEmailTemplate(effectiveEmailSettings, message.templateKey, message.content)
        : message.content,
    };
    const rendered = renderBrandedEmail(message.content, branding);
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(message.idempotencyKey ? { 'Idempotency-Key': message.idempotencyKey } : {}),
      },
      body: JSON.stringify({
        from: env.RESEND_FROM_EMAIL || 'admissions@uptrendsacademy.com',
        to: message.to,
        subject: message.subject,
        html: rendered.html,
        text: rendered.text,
        ...(message.attachments?.length ? { attachments: message.attachments } : {}),
      }),
    });
    const data = await response.json() as { id?: string; message?: string; error?: { message?: string } };
    if (!response.ok) {
      return { success: false, error: data.message || data.error?.message || `Resend returned HTTP ${response.status}.`, provider_message_id: null };
    }
    return { success: true, provider_message_id: data.id || null };
  } catch (error) {
    return { success: false, error: messageOf(error), provider_message_id: null };
  }
};

interface RequestEmailMessage {
  notification_type: 'applicant_confirmation' | 'academy_notification';
  recipient_email: string;
  subject: string;
  content: EmailContent;
  templateKey: EmailTemplateKey;
}

const sendRequestEmails = async (
  env: Env,
  messages: RequestEmailMessage[],
): Promise<void> => {
  await Promise.all(messages.map(async (message) => {
    const emailResult = await sendEmail(env, {
      to: message.recipient_email,
      subject: message.subject,
      content: message.content,
      templateKey: message.templateKey,
    });
    if (!emailResult.success) {
      console.error('Request email delivery failed.', {
        operation: `request.${message.notification_type}`,
        error: emailResult.error || 'Resend did not confirm delivery.',
      });
    }
  }));
};

type PrivateR2Object = {
  bytes: Uint8Array;
  mime: string;
};

const readPrivateR2Object = async (
  env: Env,
  key: string,
  expectedPrefix: 'applications' | 'official-document-assets' | 'official-documents',
): Promise<PrivateR2Object | Response> => {
  const validKey = expectedPrefix === 'applications'
    ? /^applications\/[0-9a-f-]+\.(?:jpg|png|webp)$/i.test(key)
    : expectedPrefix === 'official-document-assets'
      ? /^official-document-assets\/[0-9a-f-]+\.(?:jpg|png|webp)$/i.test(key)
      : /^official-documents\/(?:[0-9a-f-]+\.pdf|[0-9a-f-]+\/v[0-9]+-[0-9a-f-]+\.pdf)$/i.test(key);
  if (!validKey) return errorResponse('Private document storage metadata is invalid.', 500);
  const bucket = env.APPLICATION_MEDIA;
  if (!bucket?.get) return errorResponse('Private document storage is not configured.', 503);

  try {
    const object = await bucket.get(key);
    if (!object?.body) return errorResponse('The requested private file was not found.', 404);
    const mime = object.httpMetadata?.contentType || '';
    const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());
    if (!bytes.length || bytes.length > 10 * 1024 * 1024) {
      return errorResponse('The requested private file is empty or exceeds the size limit.', 502);
    }
    if (expectedPrefix === 'official-documents' && mime !== 'application/pdf') {
      return errorResponse('The stored official PDF has an invalid content type.', 502);
    }
    if (expectedPrefix !== 'official-documents' &&
      !['image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
      return errorResponse('The stored image has an unsupported content type.', 502);
    }
    return { bytes, mime };
  } catch (error) {
    console.error('Unable to retrieve a private official document asset.', {
      operation: 'official_document.private_r2_read',
      error: messageOf(error),
    });
    return errorResponse('Unable to retrieve a private official document asset.', 502);
  }
};

type SavedFavicon = {
  bytes: Uint8Array;
  mime: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/x-icon';
};

const loadSavedFavicon = async (env: Env): Promise<SavedFavicon | null | Response> => {
  if (!env.PUBLIC_MEDIA) return null;
  const supabase = getSupabaseClient(env, true, 'site_favicon.read');
  if (!supabase) return errorResponse('The academy favicon is currently unavailable.', 503);
  const { data, error } = await supabase
    .from('site_branding')
    .select('favicon_url')
    .limit(1)
    .maybeSingle();
  if (error) {
    console.error('The saved academy favicon could not be loaded.', {
      operation: 'site_favicon.branding_read',
      error_code: error.code || 'database_query_failed',
    });
    return errorResponse('The academy favicon is currently unavailable.', 503);
  }
  let key = objectKeyFromMetadata(env, data?.favicon_url, 'branding');
  if (!key && typeof data?.favicon_url === 'string') {
    try {
      const reference = new URL(data.favicon_url);
      const configuredHost = env.CLOUDFLARE_R2_PUBLIC_URL
        ? new URL(env.CLOUDFLARE_R2_PUBLIC_URL).hostname
        : '';
      const trustedPublicHost = reference.hostname === configuredHost || /\.r2\.dev$/i.test(reference.hostname);
      const referenceKey = decodeURIComponent(reference.pathname.replace(/^\/+/, ''));
      if (reference.protocol === 'https:' && trustedPublicHost) key = referenceKey;
    } catch {
      key = null;
    }
  }
  if (!key) return null;
  if (!/^branding\/[0-9a-f-]+\.(?:jpg|png|webp|ico)$/i.test(key)) {
    return errorResponse('The saved academy favicon reference is invalid.', 503);
  }
  const bucket = bucketForPrefix(env, 'branding');
  if (!bucket?.get) return errorResponse('Public R2 media storage is not configured.', 503);
  try {
    const object = await bucket.get(key);
    if (!object?.body) return errorResponse('The saved academy favicon could not be found.', 503);
    const mime = object.httpMetadata?.contentType;
    if (!mime || !['image/jpeg', 'image/png', 'image/webp', 'image/x-icon'].includes(mime)) {
      return errorResponse('The saved academy favicon has an unsupported image type.', 503);
    }
    const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());
    if (!bytes.length || bytes.byteLength > MAX_BRANDING_LOGO_HERO_IMAGE_BYTES) {
      return errorResponse('The saved academy favicon is empty or exceeds 3 MB.', 503);
    }
    return { bytes, mime: mime as SavedFavicon['mime'] };
  } catch (error) {
    console.error('The saved academy favicon could not be read from R2.', {
      operation: 'site_favicon.r2_read',
      error: messageOf(error),
    });
    return errorResponse('The academy favicon is currently unavailable.', 503);
  }
};

const loadPdfWatermark = async (
  env: Env,
): Promise<{ bytes: Uint8Array; mime: 'image/png' | 'image/jpeg' } | null | Response> => {
  const favicon = await loadSavedFavicon(env);
  if (isResponse(favicon)) return favicon;
  if (favicon) {
    const mime = favicon.mime;
    if (mime !== 'image/png' && mime !== 'image/jpeg') {
      return errorResponse('Re-upload the saved favicon as PNG or JPEG to use it in Official Admission PDFs.', 422);
    }
    return { bytes: favicon.bytes, mime };
  }
  return null;
};

const loadOfficialDocumentSettings = async (
  supabase: SupabaseClient,
): Promise<OfficialDocumentSettings | Response> => {
  const { data, error } = await supabase
    .from('official_document_settings')
    .select('document_data')
    .eq('setting_key', 'admission_approval')
    .maybeSingle();
  if (error) {
    console.error('Official document settings query failed.', {
      operation: 'official_document.settings.read',
      error_code: error.code || 'database_query_failed',
    });
    return errorResponse('Official document settings could not be loaded from Supabase.', 503);
  }
  const settings = mergeOfficialDocumentSettings(data?.document_data ?? DEFAULT_OFFICIAL_DOCUMENT_SETTINGS);
  if (!settings) return errorResponse('Saved official document settings are invalid. Review and save them in the admin panel.', 503);
  return settings;
};

const getSiteFavicon = async (env: Env): Promise<Response> => {
  const favicon = await loadSavedFavicon(env);
  if (isResponse(favicon)) return favicon;
  if (favicon) {
    const buffer = new ArrayBuffer(favicon.bytes.byteLength);
    new Uint8Array(buffer).set(favicon.bytes);
    return new Response(buffer, {
      headers: {
        'Content-Type': favicon.mime,
        'Cache-Control': 'no-store',
        'Pragma': 'no-cache',
        'Expires': '0',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
  return errorResponse('The academy favicon is not configured.', 404);
};

const courseFromSnapshot = (snapshot: Record<string, any>): OfficialCourse | null => {
  const program = snapshot.program;
  if (!program || typeof program !== 'object' || !String(program.name || '').trim()) return null;
  return {
    name: String(program.name),
    duration: typeof program.duration === 'string' ? program.duration : null,
    mode: typeof program.mode === 'string' ? program.mode : null,
    level: typeof program.level === 'string' ? program.level : null,
  };
};

const loadCurrentBrandingLogo = async (
  env: Env,
): Promise<{ bytes: Uint8Array; mime: 'image/jpeg' | 'image/png' } | null> => {
  const supabase = getSupabaseClient(env, true, 'official_document.branding_logo.read');
  if (!supabase) {
    console.error('Current academy branding is unavailable; the PDF header logo will be omitted.', {
      operation: 'official_document.branding_logo.read',
    });
    return null;
  }
  const { data, error } = await supabase
    .from('site_branding')
    .select('logo_url')
    .limit(1)
    .maybeSingle();
  if (error) {
    console.error('The current academy logo could not be loaded.', {
      operation: 'official_document.branding_logo.read',
      error_code: error.code || 'database_query_failed',
    });
    return null;
  }
  const logoUrl = typeof data?.logo_url === 'string' ? data.logo_url.trim() : '';
  if (!logoUrl) return null;

  const isUnsafeHost = (hostname: string): boolean => {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === '0.0.0.0' ||
      host === '::' ||
      host === '::1' ||
      host === '127.0.0.1' ||
      host === '169.254.169.254'
    ) return true;
    const ipv4 = host.match(/^\d{1,3}(?:\.\d{1,3}){3}$/);
    if (!ipv4) return host.includes(':') && (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb'));
    const octets = host.split('.').map(Number);
    return octets[0] === 10 ||
      (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) ||
      (octets[0] === 127) ||
      (octets[0] === 169 && octets[1] === 254) ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] === 192 && octets[1] === 168);
  };
  const validateLogoUrl = (value: string): URL | null => {
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || isUnsafeHost(parsed.hostname)) return null;
      return parsed;
    } catch {
      return null;
    }
  };

  let parsedUrl = validateLogoUrl(logoUrl);
  if (!parsedUrl) {
    console.error('The configured academy logo URL is invalid or unsafe; the PDF header logo will be omitted.', {
      operation: 'official_document.branding_logo.validate',
    });
    return null;
  }

  let response: Response | null = null;
  const signal = AbortSignal.timeout(5000);
  for (let redirect = 0; redirect <= 3; redirect += 1) {
    try {
      response = await fetch(parsedUrl, { redirect: 'manual', signal });
    } catch (error) {
      console.error('The current academy logo could not be fetched.', {
        operation: 'official_document.branding_logo.fetch',
        error: messageOf(error),
      });
      return null;
    }
    if (response.status < 300 || response.status >= 400) break;
    const location = response.headers.get('location');
    let redirectedUrl: string | null = null;
    if (location) {
      try {
        redirectedUrl = new URL(location, parsedUrl).toString();
      } catch {
        redirectedUrl = null;
      }
    }
    parsedUrl = redirectedUrl ? validateLogoUrl(redirectedUrl) : null;
    if (!parsedUrl) {
      console.error('The configured academy logo redirects to an invalid or unsafe URL; the PDF header logo will be omitted.', {
        operation: 'official_document.branding_logo.redirect',
      });
      return null;
    }
  }
  if (!response || !response.ok) {
    console.error('The current academy logo could not be fetched; the PDF header logo will be omitted.', {
      operation: 'official_document.branding_logo.fetch',
      status: response?.status ?? null,
    });
    return null;
  }
  const mime = response.headers.get('content-type')?.split(';', 1)[0]?.toLowerCase();
  if (mime !== 'image/png' && mime !== 'image/jpeg') {
    console.error('The configured academy logo is not PNG or JPEG; the PDF header logo will be omitted.', {
      operation: 'official_document.branding_logo.validate',
      mime: mime ?? null,
    });
    return null;
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > 3 * 1024 * 1024) {
        await reader.cancel();
        console.error('The configured academy logo exceeds 3 MB; the PDF header logo will be omitted.', {
          operation: 'official_document.branding_logo.validate',
        });
        return null;
      }
      chunks.push(chunk.value);
    }
  } catch (error) {
    console.error('The current academy logo could not be read.', {
      operation: 'official_document.branding_logo.read',
      error: messageOf(error),
    });
    return null;
  }
  if (!total) return null;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, mime };
};

const verifyEmptyRevision6UserPassword = async (userEntry: Uint8Array): Promise<boolean> => {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || userEntry.length !== 48) return false;
  const asArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    return copy.buffer;
  };

  const password = new Uint8Array();
  const validationSalt = userEntry.subarray(32, 40);
  let hash = new Uint8Array(await subtle.digest('SHA-256', asArrayBuffer(validationSalt)));
  let encrypted = new Uint8Array([0]);
  let iteration = 0;

  while (iteration < 64 || encrypted[encrypted.length - 1] > iteration - 32) {
    const repeated = new Uint8Array(hash.length * 64);
    for (let index = 0; index < 64; index += 1) {
      repeated.set(hash, index * hash.length);
    }

    const key = await subtle.importKey('raw', asArrayBuffer(hash.subarray(0, 16)), 'AES-CBC', false, ['encrypt']);
    const encryptedWithPadding = new Uint8Array(await subtle.encrypt(
      { name: 'AES-CBC', iv: asArrayBuffer(hash.subarray(16, 32)) },
      key,
      asArrayBuffer(repeated),
    ));
    encrypted = encryptedWithPadding.subarray(0, encryptedWithPadding.length - 16);

    let remainder = 0;
    for (let index = 0; index < 16; index += 1) remainder += encrypted[index];
    const algorithm = remainder % 3 === 0
      ? 'SHA-256'
      : remainder % 3 === 1
        ? 'SHA-384'
        : 'SHA-512';
    hash = new Uint8Array(await subtle.digest(algorithm, asArrayBuffer(encrypted)));
    iteration += 1;
  }

  let difference = 0;
  for (let index = 0; index < 32; index += 1) difference |= hash[index] ^ userEntry[index];
  return difference === 0;
};

const isSupportedLegacyEncryption = async (pdf: PDFDocument): Promise<boolean> => {
  const encryptionRef = pdf.context.trailerInfo.Encrypt;
  const encryption = pdf.context.lookupMaybe(encryptionRef, PDFDict);
  if (!encryption) return false;

  const encryptionKeys = new Set([
    'Filter', 'V', 'R', 'Length', 'CF', 'StmF', 'StrF',
    'O', 'OE', 'U', 'UE', 'P', 'Perms', 'EncryptMetadata',
  ]);
  if (encryption.keys().some((key) => !encryptionKeys.has(key.decodeText()))) return false;

  const name = (dictionary: PDFDict, key: string): string | undefined =>
    dictionary.lookupMaybe(PDFName.of(key), PDFName)?.decodeText();
  const number = (dictionary: PDFDict, key: string): number | undefined =>
    dictionary.lookupMaybe(PDFName.of(key), PDFNumber)?.asNumber();
  const encryptionLength = number(encryption, 'Length');
  const permissions = number(encryption, 'P');
  const cryptFilters = encryption.lookupMaybe(PDFName.of('CF'), PDFDict);
  const standardFilter = cryptFilters?.lookupMaybe(PDFName.of('StdCF'), PDFDict);
  const userEntry = encryption.lookupMaybe(PDFName.of('U'), PDFHexString)?.asBytes();
  const ownerEntry = encryption.lookupMaybe(PDFName.of('O'), PDFHexString)?.asBytes();
  const userKey = encryption.lookupMaybe(PDFName.of('UE'), PDFHexString)?.asBytes();
  const ownerKey = encryption.lookupMaybe(PDFName.of('OE'), PDFHexString)?.asBytes();
  const permissionsEntry = encryption.lookupMaybe(PDFName.of('Perms'), PDFHexString)?.asBytes();
  const encryptMetadata = encryption.get(PDFName.of('EncryptMetadata'));
  const fileIds = pdf.context.lookupMaybe(pdf.context.trailerInfo.ID, PDFArray);
  const firstFileId = fileIds?.lookupMaybe(0, PDFHexString)?.asBytes();

  if (!standardFilter ||
    !pdf.isEncrypted ||
    name(encryption, 'Filter') !== 'Standard' ||
    number(encryption, 'V') !== 5 ||
    number(encryption, 'R') !== 6 ||
    encryptionLength !== 256 ||
    name(encryption, 'StmF') !== 'StdCF' ||
    name(encryption, 'StrF') !== 'StdCF' ||
    !Number.isInteger(permissions) ||
    cryptFilters?.keys().length !== 1 ||
    name(standardFilter, 'CFM') !== 'AESV3' ||
    name(standardFilter, 'AuthEvent') !== 'DocOpen' ||
    number(standardFilter, 'Length') !== 32 ||
    standardFilter?.keys().length !== 3 ||
    !userEntry || userEntry.length !== 48 ||
    !ownerEntry || ownerEntry.length !== 48 ||
    !userKey || userKey.length !== 32 ||
    !ownerKey || ownerKey.length !== 32 ||
    !permissionsEntry || permissionsEntry.length !== 16 ||
    !firstFileId || firstFileId.length !== 16 ||
    (encryptMetadata !== undefined &&
      (!(encryptMetadata instanceof PDFBool) || !encryptMetadata.asBoolean()))) {
    return false;
  }

  return verifyEmptyRevision6UserPassword(userEntry);
};

const finalXrefStreamRef = (bytes: Uint8Array): string | null => {
  const source = new TextDecoder('latin1').decode(bytes);
  const eof = source.lastIndexOf('%%EOF');
  const marker = source.lastIndexOf('startxref', eof);
  if (eof < 0 || marker < 0 || (marker > 0 && source[marker - 1] !== '\n' && source[marker - 1] !== '\r')) {
    return null;
  }

  const offset = Number(source.slice(marker).match(/^startxref\s+(\d+)/)?.[1]);
  if (!Number.isSafeInteger(offset)) return null;
  const object = source.slice(offset);
  const header = object.match(/^(\d+)\s+(\d+)\s+obj\b/);
  const streamStart = object.search(/\bstream(?:\r\n|\n|\r)/);
  if (!header || streamStart < 0 || !/\bendstream\b/.test(object.slice(streamStart))) return null;

  const dictionary = object.slice(0, streamStart);
  if (!/\/Type\s*\/XRef\b/.test(dictionary) ||
    !/\/Size\s+\d+\b/.test(dictionary) ||
    !/\/W\s*\[\s*\d+\s+\d+\s+\d+\s*\]/.test(dictionary)) {
    return null;
  }
  return `${header[1]} ${header[2]} R`;
};

type OfficialPdfInspection =
  | { kind: 'encrypted'; document: PDFDocument }
  | { kind: 'unencrypted' }
  | null;

const inspectOfficialPdf = async (bytes: Uint8Array): Promise<OfficialPdfInspection> => {
  if (new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-') {
    return null;
  }

  try {
    const pdf = await PDFDocument.load(bytes, {
      ignoreEncryption: true,
      updateMetadata: false,
      throwOnInvalidObject: false,
    });
    const pageCount = pdf.getPages().length;
    if (pageCount === 0) return null;

    const encryptionRef = pdf.context.trailerInfo.Encrypt;
    const encryption = pdf.context.lookupMaybe(encryptionRef, PDFDict);
    if (pdf.isEncrypted || encryptionRef) {
      if (!pdf.isEncrypted || !encryption || !(await isSupportedLegacyEncryption(pdf))) return null;

      const decryptedPdf = await PDFDocument.load(bytes, {
        password: '',
        updateMetadata: false,
        throwOnInvalidObject: false,
      });
      if (decryptedPdf.isEncrypted || decryptedPdf.getPages().length !== pageCount) return null;

      const invalidObjects = decryptedPdf.context.enumerateIndirectObjects()
        .filter(([, object]) => object instanceof PDFInvalidObject);
      const xrefStreamRef = finalXrefStreamRef(bytes);
      // The parser re-reads the final xref stream with the encryption transform after already using it.
      if (invalidObjects.some(([ref]) => ref.toString() !== xrefStreamRef)) return null;
      return { kind: 'encrypted', document: decryptedPdf };
    }

    const validatedPdf = await PDFDocument.load(bytes, {
      updateMetadata: false,
      throwOnInvalidObject: true,
    });
    if (validatedPdf.isEncrypted ||
      validatedPdf.context.enumerateIndirectObjects().some(([, object]) => object instanceof PDFInvalidObject) ||
      validatedPdf.getPages().length !== pageCount) {
      return null;
    }
    return { kind: 'unencrypted' };
  } catch {
    return null;
  }
};

const prepareStoredOfficialPdfForDelivery = async (
  bytes: Uint8Array,
  issuanceId: unknown,
): Promise<Uint8Array | Response> => {
  const inspection = await inspectOfficialPdf(bytes);
  if (inspection?.kind === 'unencrypted') return bytes;
  if (inspection?.kind !== 'encrypted') {
    console.error('The stored official PDF could not be verified for delivery.', {
      operation: 'official_document.pdf.stored_verify',
    });
    return errorResponse('The stored official PDF could not be verified for safe delivery.', 502);
  }

  const safeIssuanceId = typeof issuanceId === 'string' && UUID_PATTERN.test(issuanceId)
    ? issuanceId
    : null;
  console.warn('A legacy encrypted official PDF was found; converting an in-memory copy for delivery.', {
    operation: 'official_document.pdf.legacy_encrypted',
    issuance_id: safeIssuanceId,
    stored_object_updated: false,
  });

  try {
    const legacyPdf = inspection.document;
    const pageCount = legacyPdf.getPages().length;
    if (pageCount === 0) {
      return errorResponse('The legacy Official PDF has no valid pages.', 502);
    }
    const unencryptedPdf = await PDFDocument.create();
    const pages = await unencryptedPdf.copyPages(legacyPdf, legacyPdf.getPageIndices());
    pages.forEach((page) => unencryptedPdf.addPage(page));
    const unencryptedBytes = await unencryptedPdf.save();
    if (!unencryptedBytes.length || unencryptedBytes.length > 10 * 1024 * 1024 ||
      new TextDecoder().decode(unencryptedBytes.slice(0, 5)) !== '%PDF-') {
      return errorResponse('The converted official PDF is empty, too large, or invalid.', 502);
    }

    const verifiedPdf = await PDFDocument.load(unencryptedBytes, {
      updateMetadata: false,
      throwOnInvalidObject: true,
    });
    if (verifiedPdf.isEncrypted ||
      verifiedPdf.context.trailerInfo.Encrypt ||
      verifiedPdf.context.enumerateIndirectObjects().some(([, object]) => object instanceof PDFInvalidObject) ||
      verifiedPdf.getPages().length !== pageCount) {
      console.error('The legacy official PDF conversion did not preserve an unencrypted document.', {
        operation: 'official_document.pdf.legacy_conversion_verify',
        issuance_id: safeIssuanceId,
      });
      return errorResponse('The legacy Official PDF could not be verified for unencrypted delivery.', 502);
    }
    return unencryptedBytes;
  } catch (error) {
    console.error('The legacy encrypted official PDF could not be converted for delivery.', {
      operation: 'official_document.pdf.legacy_conversion',
      issuance_id: safeIssuanceId,
      error: messageOf(error),
    });
    return errorResponse('The legacy Official PDF is encrypted and could not be safely converted for delivery.', 502);
  }
};

const generatePdfFromSnapshot = async (
  env: Env,
  snapshotValue: unknown,
): Promise<Uint8Array | Response> => {
  if (!snapshotValue || typeof snapshotValue !== 'object' || Array.isArray(snapshotValue)) {
    return errorResponse('The saved official document snapshot is invalid.', 500);
  }
  const snapshot = snapshotValue as Record<string, any>;
  const application = snapshot.application;
  if (!application || typeof application !== 'object' ||
    typeof application.student_name !== 'string' ||
    typeof application.application_reference !== 'string' ||
    typeof application.student_id !== 'string') {
    return errorResponse('The approved application is missing required official document details.', 500);
  }
  const settings = mergeOfficialDocumentSettings(snapshot.document_settings ?? DEFAULT_OFFICIAL_DOCUMENT_SETTINGS);
  if (!settings) return errorResponse('The saved document settings in the official snapshot are invalid.', 500);

  const assets: Parameters<typeof generateOfficialPdf>[0]['assets'] = {};
  if (typeof application.photo_object_key === 'string' && application.photo_object_key) {
    const photo = await readPrivateR2Object(env, application.photo_object_key, 'applications');
    if (isResponse(photo)) return photo;
    if (photo.mime === 'image/webp') {
      return errorResponse('This applicant photo must be converted to JPEG or PNG before an official PDF can be generated.', 422);
    }
    assets.studentPhoto = { bytes: photo.bytes, mime: photo.mime as 'image/jpeg' | 'image/png' };
  }
  const watermark = await loadPdfWatermark(env);
  if (isResponse(watermark)) return watermark;
  if (watermark) assets.watermark = watermark;
  if (settings.layout.showLogo) {
    const headerLogo = await loadCurrentBrandingLogo(env);
    if (headerLogo) assets.headerLogo = headerLogo;
  }
  if (settings.layout.showDecorations && settings.graphicObjectKey) {
    const graphic = await readPrivateR2Object(env, settings.graphicObjectKey, 'official-document-assets');
    if (isResponse(graphic)) return graphic;
    if (graphic.mime === 'image/webp') return errorResponse('The configured PDF decorative graphic must be JPEG or PNG.', 422);
    assets.graphic = { bytes: graphic.bytes, mime: graphic.mime as 'image/jpeg' | 'image/png' };
  }

  const joining = snapshot.joining_information;
  const joiningInformation = joining && typeof joining === 'object'
    ? joining as {
      joiningDate: string;
      classSchedule: string;
      classTimings: string;
      venue: string;
    }
    : undefined;
  const course = courseFromSnapshot(snapshot);
  const allowedSections = ['student', 'course', 'joining'] as const;
  const pdfSettings = {
    ...settings,
    layout: {
      ...settings.layout,
      visibleSections: [...allowedSections],
      sectionOrder: [...allowedSections],
    },
  };
  try {
    const pdfInput: Parameters<typeof generateOfficialPdf>[0] = {
      settings: pdfSettings,
      student: {
        fullName: application.student_name,
        studentId: application.student_id,
        applicationNumber: application.application_reference,
        admissionDate: typeof application.approved_at === 'string' ? application.approved_at : null,
        qualificationCategory: ['Student', 'Graduate', 'Working'].includes(application.qualification_category)
          ? application.qualification_category
          : null,
        gender: application.gender === 'Male' || application.gender === 'Female' || application.gender === 'Other'
          ? application.gender
          : null,
        qualification: application.qualification || '',
        programName: application.program_name || '',
        email: application.email || '',
        mobile: application.mobile || '',
        parentEmail: application.parent_email || null,
        parentPhone: application.parent_phone || null,
        dateOfBirth: application.date_of_birth || null,
        address: application.address || null,
        schoolName: application.school_name || null,
        collegeName: application.college_name || null,
        occupation: application.occupation || null,
        place: application.place || null,
        city: application.city || null,
      },
      course,
      joiningInformation,
      assets,
      previewOnly: snapshot.preview_only === true,
    };
    if (containsKannadaText({
      settings: pdfInput.settings,
      student: pdfInput.student,
      course: pdfInput.course,
      joiningInformation: pdfInput.joiningInformation,
    })) {
      pdfInput.assets = {
        ...assets,
        kannadaFonts: await loadKannadaFonts(env),
      };
    }
    const bytes = await generateOfficialPdf(pdfInput);
    if (!bytes.length || bytes.length > 10 * 1024 * 1024 ||
      new TextDecoder().decode(bytes.slice(0, 5)) !== '%PDF-') {
      return errorResponse('The generated official PDF is empty, too large, or invalid.', 500);
    }
    return bytes;
  } catch (error) {
    console.error('Official PDF generation failed.', {
      operation: 'official_document.pdf.generate',
      error: messageOf(error),
    });
    return errorResponse('The official PDF could not be generated. Check saved settings and Worker logs.', 503);
  }
};

const ensureIssuedOfficialPdf = async (
  supabase: SupabaseClient,
  env: Env,
  issuance: Record<string, any>,
  snapshot: unknown,
  applicationId: string,
): Promise<Uint8Array | Response> => {
  const versionNumber = Number.isInteger(issuance.version_number) ? issuance.version_number : 1;
  const storedKey = typeof issuance.pdf_object_key === 'string'
    ? issuance.pdf_object_key.trim()
    : '';
  if (issuance.status === 'ready' &&
    !new RegExp(`^official-documents/${applicationId}/v[0-9]+-[0-9a-f-]+\\.pdf$`, 'i').test(storedKey)) {
    return errorResponse('The issued official PDF is marked ready but its storage key is missing or invalid.', 500);
  }
  if (issuance.status === 'ready' || storedKey) {
    if (storedKey && !new RegExp(`^official-documents/${applicationId}/v[0-9]+-[0-9a-f-]+\\.pdf$`, 'i').test(storedKey)) {
      return errorResponse('The issued official PDF has a missing or invalid storage key.', 500);
    }
    if (storedKey) {
      const stored = await readPrivateR2Object(env, storedKey, 'official-documents');
      if (!isResponse(stored)) return prepareStoredOfficialPdfForDelivery(stored.bytes, issuance.id);
      if (stored.status !== 404) return stored;
      if (issuance.issuance_type === 'payment_update') return stored;
    }
    return generatePdfFromSnapshot(env, snapshot);
  }

  const bytes = await generatePdfFromSnapshot(env, snapshot);
  if (isResponse(bytes)) return bytes;
  const bucket = env.APPLICATION_MEDIA;
  if (!bucket) return errorResponse('Private official document storage is not configured.', 503);
  const key = `official-documents/${applicationId}/v${versionNumber}-${issuance.id}.pdf`;
  return withApplicationErasureWriteLease(supabase, applicationId, async () => {
    try {
      await bucket.put(key, bytes, { httpMetadata: { contentType: 'application/pdf' } });
    } catch (error) {
      console.error('Unable to store generated official PDF.', {
        operation: 'official_document.pdf.store',
        error: messageOf(error),
      });
      return errorResponse('The official PDF could not be stored in private R2 storage.', 502);
    }

    const { error } = await supabase
      .from('official_document_issuances')
      .update({ pdf_object_key: key, status: 'ready', generated_at: new Date().toISOString() })
      .eq('id', issuance.id);
    if (error) {
      console.error('Unable to record generated official PDF storage key.', {
        operation: 'official_document.issuance.update',
        error_code: error.code || 'database_query_failed',
      });
      return errorResponse('The official PDF was stored but its issuance record could not be updated.', 502);
    }
    return bytes;
  });
};

const readTable = async (
  supabase: SupabaseClient,
  table: string,
  columns: string,
  options: { publishedColumn?: string; orderColumn: string; ascending?: boolean },
): Promise<Response> => {
  let query: any = supabase.from(table).select(columns);
  if (options.publishedColumn) query = query.eq(options.publishedColumn, true);
  const { data, error } = await query.order(options.orderColumn, { ascending: options.ascending ?? true });
  if (error) return errorResponse(`Unable to read ${table}: ${error.message}`, 500);
  return json(data || []);
};

const READ_COLUMNS = {
  programs: 'id,title,slug,short_description,description,duration,course_mode,level,target_audience,age_range,image_url,image_object_key,is_published,display_order,created_at,updated_at',
  announcements: 'id,content,is_active,display_order,button_action,created_at,updated_at',
  reviews: 'id,author_name,rating,review_text,source,is_published,created_at,updated_at',
  media: 'id,media_type,title,caption,r2_object_key,media_url,youtube_url,youtube_video_id,cover_image_url,alt_text,audience_tag,is_published,display_order,created_at,updated_at',
  faqs: 'id,question,answer,is_published,display_order,created_at,updated_at',
  applications: 'id,application_reference,student_id,student_name,mobile,email,gender,qualification,qualification_category,parent_phone,parent_email,school_name,college_name,occupation,place,city,program_id,program_name,date_of_birth,address,photo_object_key,photo_data_url,message,status,approved_by_name,approved_at,joining_information,created_at',
  demoClassRequests: 'id,full_name,mobile,email,gender,program_name,qualification_category,parent_name,school_or_college_name,college_name,profession,educational_qualification,date_of_birth,address,city,additional_information,status,internal_notes,created_at',
  notifications: 'id,application_id,notification_type,recipient_email,status,provider_message_id,error_message,pdf_attached,sent_at,created_at,updated_at,official_document_issuance_id',
  callbacks: 'id,full_name,mobile,email,gender,program_name,preferred_contact_time,message,consent,status,internal_notes,created_at,updated_at',
  profiles: 'id,email,full_name,role,is_active,created_at,updated_at',
} as const;

const adminTable = async (
  request: Request,
  env: Env,
  table: string,
  columns: string,
  orderColumn: string,
  ascending = false,
  minimumRole: AdminProfile['role'] = 'staff',
): Promise<Response> => {
  const auth = await requireAdmin(request, env, minimumRole);
  if (isResponse(auth)) return auth;
  return readTable(auth.supabase, table, columns, { orderColumn, ascending });
};

const getAdminApplications = async (request: Request, env: Env): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'staff');
  if (isResponse(auth)) return auth;
  const { data, error } = await auth.supabase
    .from('applications')
    .select(READ_COLUMNS.applications)
    .order('created_at', { ascending: false });
  if (error) return errorResponse(`Unable to read applications: ${error.message}`, 500);
  return json(data || []);
};

const createProgram = async (request: Request, env: Env): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'admin');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;

  const fields = ['title', 'short_description', 'description', 'target_audience'] as const;
  const validated: Record<string, string> = {};
  for (const field of fields) {
    const value = requiredString(body[field], field.replaceAll('_', ' '), field === 'description' ? 10000 : 500);
    if (isResponse(value)) return value;
    validated[field] = value;
  }

  const suppliedSlug = optionalString(body.slug, 'slug', 160);
  if (isResponse(suppliedSlug)) return suppliedSlug;
  const slug = (suppliedSlug || validated.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')).toLowerCase();
  if (!slug) return errorResponse('A valid program slug is required.', 400);

  let displayOrder = 0;
  if (Number.isInteger(body.display_order)) {
    displayOrder = Number(body.display_order);
  } else {
    const { data: lastProgram, error: orderError } = await auth.supabase
      .from('programs').select('display_order').order('display_order', { ascending: false }).limit(1).maybeSingle();
    if (orderError) return errorResponse(`Unable to determine program display order: ${orderError.message}`, 500);
    displayOrder = (lastProgram?.display_order || 0) + 1;
  }

  const duration = optionalString(body.duration, 'duration', 200);
  const courseMode = optionalString(body.course_mode, 'course mode', 200);
  const level = optionalString(body.level, 'level', 200);
  const ageRange = optionalString(body.age_range, 'age range', 200);
  const suppliedImageUrl = optionalString(body.image_url, 'image URL', 2048);
  if (isResponse(duration)) return duration;
  if (isResponse(courseMode)) return courseMode;
  if (isResponse(level)) return level;
  if (isResponse(ageRange)) return ageRange;
  if (isResponse(suppliedImageUrl)) return suppliedImageUrl;

  let imageUrl = suppliedImageUrl || 'https://images.unsplash.com/photo-1543269865-cbf427effbad?auto=format&fit=crop&w=800&q=80';
  let imageObjectKey: string | null = null;

  if (body.image_file_base64 !== undefined) {
    const image = decodeImage(body.image_file_base64, MAX_MEDIA_BYTES);
    if (isResponse(image)) return image;
    const upload = await uploadToR2(env, image, 'programs');
    if (isResponse(upload)) return upload;
    imageUrl = upload.url;
    imageObjectKey = upload.key;
  } else if (body.image_object_key !== undefined && body.image_object_key !== null && body.image_object_key !== '') {
    return errorResponse('An image object key can only be set by uploading a program image.', 400);
  }

  const row = {
    title: validated.title,
    slug,
    short_description: validated.short_description,
    description: validated.description,
    target_audience: validated.target_audience,
    duration,
    course_mode: courseMode,
    level,
    age_range: ageRange,
    image_url: imageUrl,
    image_object_key: imageObjectKey,
    is_published: body.is_published === true,
    display_order: displayOrder,
  };

  const { data, error } = await auth.supabase.from('programs').insert(row).select().single();
  if (error) {
    if (imageObjectKey) {
      try { await deleteFromR2(env, imageObjectKey, 'programs'); } catch {}
    }
    return errorResponse(`Failed to create program: ${error.message}`, 500);
  }
  return json(data, 201);
};

const updateProgram = async (request: Request, env: Env, id: string): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'admin');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;

  const { data: current, error: currentError } = await auth.supabase
    .from('programs')
    .select('id,image_url,image_object_key')
    .eq('id', id)
    .maybeSingle();
  if (currentError) return errorResponse(`Failed to load program: ${currentError.message}`, 500);
  if (!current) return errorResponse('Program not found.', 404);

  const updates: Record<string, unknown> = {};
  for (const field of ['title', 'slug', 'short_description', 'description', 'target_audience', 'duration', 'course_mode', 'level', 'age_range', 'image_url'] as const) {
    if (body[field] === undefined) continue;
    const value = field === 'duration' || field === 'course_mode' || field === 'level' || field === 'age_range' || field === 'image_url'
      ? optionalString(body[field], field.replaceAll('_', ' '), field === 'image_url' ? 2048 : 200)
      : requiredString(body[field], field.replaceAll('_', ' '), field === 'description' ? 10000 : 500);
    if (isResponse(value)) return value;
    updates[field] = value;
  }

  if (body.image_object_key !== undefined) {
    return errorResponse('An image object key can only be changed by uploading a program image.', 400);
  }

  let newImageObjectKey: string | null = null;
  if (body.image_file_base64 !== undefined) {
    const image = decodeImage(body.image_file_base64, MAX_MEDIA_BYTES);
    if (isResponse(image)) return image;

    const upload = await uploadToR2(env, image, 'programs');
    if (isResponse(upload)) return upload;

    newImageObjectKey = upload.key;
    updates.image_url = upload.url;
    updates.image_object_key = upload.key;
  }

  if (body.is_published !== undefined) {
    if (typeof body.is_published !== 'boolean') {
      if (newImageObjectKey) {
        try { await deleteFromR2(env, newImageObjectKey, 'programs'); } catch {}
      }
      return errorResponse('is_published must be a boolean.', 400);
    }
    updates.is_published = body.is_published;
  }

  if (body.display_order !== undefined) {
    if (!Number.isInteger(body.display_order)) {
      if (newImageObjectKey) {
        try { await deleteFromR2(env, newImageObjectKey, 'programs'); } catch {}
      }
      return errorResponse('display_order must be an integer.', 400);
    }
    updates.display_order = body.display_order;
  }

  if (!Object.keys(updates).length) {
    return errorResponse('At least one editable program field is required.', 400);
  }

  const { data, error } = await auth.supabase
    .from('programs').update(updates).eq('id', id).select().maybeSingle();

  if (error || !data) {
    if (newImageObjectKey) {
      try { await deleteFromR2(env, newImageObjectKey, 'programs'); } catch {}
    }
    if (error) return errorResponse(`Failed to update program: ${error.message}`, 500);
    return errorResponse('Program not found.', 404);
  }

  if (newImageObjectKey) {
    const previousReference = current.image_object_key || current.image_url;
    const previousKey = objectKeyFromMetadata(env, previousReference, 'programs');
    if (previousKey && previousKey !== newImageObjectKey) {
      try {
        await deleteFromR2(env, previousKey, 'programs');
      } catch {
        // Preserve the successful program update if old-image cleanup fails.
      }
    }
  }

  return json(data);
};

const deleteRow = async (request: Request, env: Env, table: string, id: string, minimumRole: AdminProfile['role'], label: string): Promise<Response> => {
  const auth = await requireAdmin(request, env, minimumRole);
  if (isResponse(auth)) return auth;

  let objectKey: string | null = null;
  let storagePrefix: 'demo-class-requests' | 'programs' | null = null;
  if (table === 'demo_class_requests' || table === 'programs') {
    try {
      if (table === 'demo_class_requests') {
        const { data: existing, error: readError } = await auth.supabase
          .from(table)
          .select('id,photo_object_key')
          .eq('id', id)
          .maybeSingle();
        if (!readError && existing) {
          objectKey = existing.photo_object_key || null;
          storagePrefix = 'demo-class-requests';
        }
      } else {
        const { data: existing, error: readError } = await auth.supabase
          .from(table)
          .select('id,image_object_key,image_url')
          .eq('id', id)
          .maybeSingle();
        if (!readError && existing) {
          objectKey = existing.image_object_key
            ? objectKeyFromMetadata(env, existing.image_object_key, 'programs')
            : objectKeyFromMetadata(env, existing.image_url, 'programs');
          storagePrefix = 'programs';
        }
      }
    } catch {
      // Existing test integrations and deployments without pre-delete reads still permit database deletion.
      objectKey = null;
    }
  }

  const { data, error } = await auth.supabase.from(table).delete().eq('id', id).select('id').maybeSingle();
  if (error) return errorResponse(`Unable to delete ${label}: ${error.message}`, 500);
  if (!data) return errorResponse(`${label} not found.`, 404);

  if (objectKey && storagePrefix) {
    try {
      if (storagePrefix === 'demo-class-requests') {
        if (!/^demo-class-requests\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/i.test(objectKey)) {
          throw new Error('Stored demo request photo key is invalid.');
        }
        if (!env.APPLICATION_MEDIA) throw new Error('Private application R2 storage is not configured.');
        await env.APPLICATION_MEDIA.delete(objectKey);
      } else {
        await deleteFromR2(env, objectKey, 'programs');
      }
    } catch (cleanupError) {
      return json({
        error: `${label} record was deleted, but an associated R2 object could not be removed.`,
        storage_error: messageOf(cleanupError),
        orphaned_object_key: objectKey,
      }, 502);
    }
  }
  return json({ success: true, message: `${label} deleted successfully.` });
};

const deleteProgram = async (request: Request, env: Env, id: string): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'admin');
  if (isResponse(auth)) return auth;

  const { data: program, error: readError } = await auth.supabase
    .from('programs')
    .select('id,image_object_key,image_url')
    .eq('id', id)
    .maybeSingle();
  if (readError) return errorResponse(`Unable to load program: ${readError.message}`, 500);
  if (!program) return errorResponse('Program not found.', 404);

  const objectKey = program.image_object_key
    ? objectKeyFromMetadata(env, program.image_object_key, 'programs')
    : objectKeyFromMetadata(env, program.image_url, 'programs');
  if ((program.image_object_key || program.image_url) && !objectKey) {
    return errorResponse('Stored program R2 object key is invalid; refusing to delete the record.', 500);
  }

  const { data, error } = await auth.supabase
    .from('programs')
    .delete()
    .eq('id', id)
    .select('id')
    .maybeSingle();
  if (error) return errorResponse(`Unable to delete Program: ${error.message}`, 500);
  if (!data) return errorResponse('Program not found.', 404);

  if (objectKey) {
    try {
      await deleteFromR2(env, objectKey, 'programs');
    } catch (cleanupError) {
      return json({
        error: 'The program record was deleted, but its R2 image could not be removed.',
        storage_error: messageOf(cleanupError),
        orphaned_object_key: objectKey,
      }, 502);
    }
  }
  return json({ success: true, message: 'Program deleted successfully.' });
};

const deleteDemoClassRequest = async (request: Request, env: Env, id: string): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'admin');
  if (isResponse(auth)) return auth;

  const { data: demoRequest, error: readError } = await auth.supabase
    .from('demo_class_requests')
    .select('id,photo_object_key')
    .eq('id', id)
    .maybeSingle();
  if (readError) return errorResponse(`Unable to load demo class request: ${readError.message}`, 500);
  if (!demoRequest) return errorResponse('Demo class request not found.', 404);

  const objectKey = demoRequest.photo_object_key;
  if (objectKey) {
    if (!/^demo-class-requests\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/i.test(objectKey)) {
      return errorResponse('Stored demo request photo key is invalid; refusing to delete the record.', 500);
    }
    const references = await Promise.all([
      auth.supabase.from('demo_class_requests').select('id').eq('photo_object_key', objectKey).limit(2),
      auth.supabase.from('applications').select('id').eq('photo_object_key', objectKey).limit(1),
    ]);
    if (references.some(({ error }) => error)) {
      return errorResponse('Unable to verify whether the demo request photo is still in use.', 500);
    }
    const remainingReference = references[0].data?.some((row: { id: string }) => row.id !== id)
      || (references[1].data?.length || 0) > 0;
    if (remainingReference) {
      return errorResponse('The photo is shared by another record and will not be deleted.', 409);
    }
  }

  const { data, error } = await auth.supabase
    .from('demo_class_requests')
    .delete()
    .eq('id', id)
    .select('id')
    .maybeSingle();
  if (error) return errorResponse(`Unable to delete Demo class request: ${error.message}`, 500);
  if (!data) return errorResponse('Demo class request not found.', 404);

  if (objectKey) {
    try {
      await deleteFromR2(env, objectKey, 'demo-class-requests');
    } catch (cleanupError) {
      return json({
        error: 'The demo class request record was deleted, but its R2 photo could not be removed.',
        storage_error: messageOf(cleanupError),
        orphaned_object_key: objectKey,
      }, 502);
    }
  }
  return json({ success: true, message: 'Demo class request deleted successfully.' });
};

const deleteTeamMember = async (request: Request, env: Env, id: string): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;

  const { data: member, error: readError } = await auth.supabase
    .from('team_members')
    .select('id,photo_object_key')
    .eq('id', id)
    .maybeSingle();
  if (readError) return errorResponse(`Unable to load instructor: ${readError.message}`, 500);
  if (!member) return errorResponse('Instructor not found.', 404);

  const objectKey = member.photo_object_key;
  if (objectKey) {
    if (!isAboutUsObjectKey(objectKey)) {
      return errorResponse('Stored instructor R2 object key is invalid; refusing to delete the profile.', 500);
    }
    const [members, videos] = await Promise.all([
      auth.supabase.from('team_members').select('id').eq('photo_object_key', objectKey).limit(2),
      auth.supabase.from('about_us_video_configurations').select('id').eq('poster_object_key', objectKey).limit(1),
    ]);
    if (members.error || videos.error) {
      return errorResponse('Unable to verify whether the instructor photo is still in use.', 500);
    }
    const sharedByAnother = (members.data?.some((row: { id: string }) => row.id !== id) || false)
      || (videos.data?.length || 0) > 0;
    if (sharedByAnother) {
      return errorResponse('The instructor photo is shared by another record and will not be deleted.', 409);
    }
  }

  const { data, error } = await auth.supabase
    .from('team_members')
    .delete()
    .eq('id', id)
    .select('id')
    .maybeSingle();
  if (error) return errorResponse(`Unable to delete instructor: ${error.message}`, 500);
  if (!data) return errorResponse('Instructor not found.', 404);

  if (objectKey) {
    if (!env.APPLICATION_MEDIA) {
      return json({ error: 'The instructor record was deleted, but private R2 storage is not configured.', orphaned_object_key: objectKey }, 503);
    }
    try {
      await env.APPLICATION_MEDIA.delete(objectKey);
    } catch (cleanupError) {
      return json({
        error: 'The instructor record was deleted, but its R2 photo could not be removed.',
        storage_error: messageOf(cleanupError),
        orphaned_object_key: objectKey,
      }, 502);
    }
  }
  return json({ success: true, message: 'Instructor profile deleted.' });
};

const createAnnouncement = async (request: Request, env: Env): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'admin');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  if (typeof body.content !== 'string' || !body.content.trim()) return errorResponse('content is required.', 400);
  if (body.content.length > 4000) return errorResponse('content must be 4000 characters or fewer.', 400);
  const content = body.content;
  if (body.is_active !== undefined && typeof body.is_active !== 'boolean') return errorResponse('is_active must be a boolean.', 400);
  if (body.display_order !== undefined && !Number.isInteger(body.display_order)) return errorResponse('display_order must be an integer.', 400);
  if (body.button_action !== undefined && body.button_action !== null &&
      body.button_action !== 'application' && body.button_action !== 'demo') {
    return errorResponse('button_action must be application, demo, or null.', 400);
  }
  let displayOrder = Number(body.display_order);
  if (!Number.isInteger(body.display_order)) {
    const { data: lastAnnouncement, error: orderError } = await auth.supabase
      .from('announcements').select('display_order').order('display_order', { ascending: false }).limit(1).maybeSingle();
    if (orderError) return errorResponse(`Unable to determine announcement display order: ${orderError.message}`, 500);
    displayOrder = (lastAnnouncement?.display_order || 0) + 1;
  }

  const { data, error } = await auth.supabase.from('announcements').insert({
    content,
    is_active: body.is_active !== false,
    display_order: displayOrder,
    button_action: body.button_action ?? null,
  }).select().single();
  if (error) return errorResponse(`Failed to create announcement: ${error.message}`, 500);
  return json(data, 201);
};

const updateAnnouncement = async (request: Request, env: Env, id: string): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'admin');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  const updates: Record<string, unknown> = {};
  if (body.content !== undefined) {
    if (typeof body.content !== 'string' || !body.content.trim()) return errorResponse('content is required.', 400);
    if (body.content.length > 4000) return errorResponse('content must be 4000 characters or fewer.', 400);
    const content = body.content;
    updates.content = content;
  }
  if (body.is_active !== undefined) {
    if (typeof body.is_active !== 'boolean') return errorResponse('is_active must be a boolean.', 400);
    updates.is_active = body.is_active;
  }
  if (body.display_order !== undefined) {
    if (!Number.isInteger(body.display_order)) return errorResponse('display_order must be an integer.', 400);
    updates.display_order = body.display_order;
  }
  if (body.button_action !== undefined) {
    if (body.button_action !== null && body.button_action !== 'application' && body.button_action !== 'demo') {
      return errorResponse('button_action must be application, demo, or null.', 400);
    }
    updates.button_action = body.button_action;
  }
  if (!Object.keys(updates).length) return errorResponse('At least one editable announcement field is required.', 400);
  const { data, error } = await auth.supabase.from('announcements').update(updates).eq('id', id).select().maybeSingle();
  if (error) return errorResponse(`Failed to update announcement: ${error.message}`, 500);
  return data ? json(data) : errorResponse('Announcement not found.', 404);
};

const createFaq = async (request: Request, env: Env): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'admin');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  const question = requiredString(body.question, 'question', 1000);
  const answer = requiredString(body.answer, 'answer', 10000);
  if (isResponse(question)) return question;
  if (isResponse(answer)) return answer;
  if (body.is_published !== undefined && typeof body.is_published !== 'boolean') return errorResponse('is_published must be a boolean.', 400);
  let displayOrder = Number(body.display_order);
  if (!Number.isInteger(body.display_order)) {
    const { data: lastFaq, error: orderError } = await auth.supabase
      .from('faqs').select('display_order').order('display_order', { ascending: false }).limit(1).maybeSingle();
    if (orderError) return errorResponse(`Unable to determine FAQ display order: ${orderError.message}`, 500);
    displayOrder = (lastFaq?.display_order || 0) + 1;
  }
  const { data, error } = await auth.supabase.from('faqs').insert({
    question, answer, is_published: body.is_published !== false,
    display_order: displayOrder,
  }).select().single();
  if (error) return errorResponse(`Failed to create FAQ: ${error.message}`, 500);
  return json(data, 201);
};

const validateReviewFields = (body: Record<string, unknown>, partial = false): Record<string, unknown> | Response => {
  const updates: Record<string, unknown> = {};
  for (const [field, maxLength] of [['author_name', 300], ['review_text', 10000], ['source', 300]] as const) {
    if (partial && body[field] === undefined) continue;
    if (field === 'source' && body[field] === undefined) continue;
    const value = field === 'source'
      ? optionalString(body[field], field, maxLength)
      : requiredString(body[field], field.replaceAll('_', ' '), maxLength);
    if (isResponse(value)) return value;
    updates[field] = value;
  }

  if (body.rating !== undefined || !partial) {
    if (!Number.isInteger(body.rating) || Number(body.rating) < 1 || Number(body.rating) > 5) {
      return errorResponse('rating must be an integer from 1 to 5.', 400);
    }
    updates.rating = body.rating;
  }
  if (body.is_published !== undefined) {
    if (typeof body.is_published !== 'boolean') return errorResponse('is_published must be a boolean.', 400);
    updates.is_published = body.is_published;
  }
  return updates;
};

const createReview = async (request: Request, env: Env): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'staff');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  const values = validateReviewFields(body);
  if (isResponse(values)) return values;
  const { data, error } = await auth.supabase.from('reviews').insert(values).select(READ_COLUMNS.reviews).single();
  if (error) return errorResponse(`Failed to create review: ${error.message}`, 500);
  return json(data, 201);
};

const updateReview = async (request: Request, env: Env, id: string): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'staff');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  const values = validateReviewFields(body, true);
  if (isResponse(values)) return values;
  if (!Object.keys(values).length) return errorResponse('At least one editable review field is required.', 400);
  const { data, error } = await auth.supabase.from('reviews').update(values).eq('id', id).select(READ_COLUMNS.reviews).maybeSingle();
  if (error) return errorResponse(`Failed to update review: ${error.message}`, 500);
  return data ? json(data) : errorResponse('Review not found.', 404);
};

const updateFaq = async (request: Request, env: Env, id: string): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'admin');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  const updates: Record<string, unknown> = {};
  for (const field of ['question', 'answer'] as const) {
    if (body[field] === undefined) continue;
    const value = requiredString(body[field], field, field === 'answer' ? 10000 : 1000);
    if (isResponse(value)) return value;
    updates[field] = value;
  }
  if (body.is_published !== undefined) {
    if (typeof body.is_published !== 'boolean') return errorResponse('is_published must be a boolean.', 400);
    updates.is_published = body.is_published;
  }
  if (body.display_order !== undefined) {
    if (!Number.isInteger(body.display_order)) return errorResponse('display_order must be an integer.', 400);
    updates.display_order = body.display_order;
  }
  if (!Object.keys(updates).length) return errorResponse('At least one editable FAQ field is required.', 400);
  const { data, error } = await auth.supabase.from('faqs').update(updates).eq('id', id).select().maybeSingle();
  if (error) return errorResponse(`Failed to update FAQ: ${error.message}`, 500);
  return data ? json(data) : errorResponse('FAQ not found.', 404);
};

const createMedia = async (request: Request, env: Env): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'admin');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;

  const title = requiredString(body.title, 'Media title', 300);
  if (isResponse(title)) return title;
  if (!isAudienceTag(body.audience_tag)) {
    return errorResponse('A valid audience_tag is required.', 400);
  }
  const mediaType = body.media_type === 'video' ? 'video' : body.media_type === undefined || body.media_type === 'photo' ? 'photo' : null;
  if (!mediaType) return errorResponse('media_type must be either photo or video.', 400);
  const caption = optionalString(body.caption, 'caption', 5000);
  const altText = optionalString(body.alt_text, 'alt_text', 1000);
  const coverImageUrl = optionalString(body.cover_image_url, 'cover_image_url', 2048);
  for (const value of [caption, altText, coverImageUrl]) if (isResponse(value)) return value;
  if (body.is_published !== undefined && typeof body.is_published !== 'boolean') return errorResponse('is_published must be a boolean.', 400);
  if (body.display_order !== undefined && !Number.isInteger(body.display_order)) return errorResponse('display_order must be an integer.', 400);
  const displayOrder = typeof body.display_order === 'number' && Number.isInteger(body.display_order)
    ? body.display_order
    : 0;
  const { data: matchingOrder, error: orderLookupError } = await auth.supabase.from('media_items')
    .select('id,title')
    .eq('display_order', displayOrder)
    .limit(1);
  if (orderLookupError) return errorResponse(`Unable to verify media display order: ${orderLookupError.message}`, 500);
  if (matchingOrder?.length) {
    return errorResponse(
      `This display order number is already taken by "${matchingOrder[0].title}". Please choose another number.`,
      409,
    );
  }

  let youtube: ReturnType<typeof safeYouTube> = null;
  if (mediaType === 'video') {
    youtube = safeYouTube(body.youtube_url);
    if (!youtube) return errorResponse('A valid YouTube URL is required for video entries.', 400);
  }

  let uploaded: { key: string; url: string } | null = null;
  let uploadedCover: { key: string; url: string } | null = null;
  let mediaUrl = optionalString(body.media_url, 'media_url', 2048);
  if (isResponse(mediaUrl)) return mediaUrl;
  if (mediaType === 'photo' && body.media_file_base64 !== undefined) {
    const image = decodeImage(body.media_file_base64, MAX_MEDIA_BYTES);
    if (isResponse(image)) return image;
    const upload = await uploadToR2(env, image, 'media');
    if (isResponse(upload)) return upload;
    uploaded = upload;
    mediaUrl = upload.url;
  }
  if (body.cover_file_base64 !== undefined) {
    const image = decodeImage(body.cover_file_base64, MAX_MEDIA_BYTES);
    if (isResponse(image)) {
      if (uploaded) {
        try { await deleteFromR2(env, uploaded.key, 'media'); } catch {}
      }
      return image;
    }
    const upload = await uploadToR2(env, image, 'media');
    if (isResponse(upload)) {
      if (uploaded) {
        try { await deleteFromR2(env, uploaded.key, 'media'); } catch {}
      }
      return upload;
    }
    uploadedCover = upload;
  }

  const { data, error } = await auth.supabase.from('media_items').insert({
    media_type: mediaType,
    title,
    caption,
    r2_object_key: uploaded?.key || null,
    media_url: mediaType === 'video' ? null : mediaUrl,
    youtube_url: youtube?.url || null,
    youtube_video_id: youtube?.id || null,
    cover_image_url: uploadedCover?.url || coverImageUrl,
    alt_text: altText || title,
    audience_tag: body.audience_tag,
    is_published: body.is_published !== false,
    display_order: displayOrder,
  }).select().single();

  if (error) {
    const orphaned: string[] = [];
    for (const file of [uploaded, uploadedCover]) {
      if (!file) continue;
      try {
        await deleteFromR2(env, file.key, 'media');
      } catch {
        orphaned.push(file.key);
      }
    }
    if (orphaned.length) {
      return json({
        error: `Failed to create media item: ${error.message}`,
        orphaned_object_keys: orphaned,
      }, 502);
    }
    return errorResponse(`Failed to create media item: ${error.message}`, 500);
  }
  return json(data, 201);
};

const updateMedia = async (request: Request, env: Env, id: string): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'admin');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  const { data: current, error: readError } = await auth.supabase.from('media_items')
    .select('id,media_type,title,caption,r2_object_key,media_url,youtube_url,youtube_video_id,cover_image_url,alt_text,is_published,display_order')
    .eq('id', id).maybeSingle();
  if (readError) return errorResponse(`Unable to load media item: ${readError.message}`, 500);
  if (!current) return errorResponse('Media item not found.', 404);
  const requestedDisplayOrder = body.display_order === undefined ? current.display_order : body.display_order;
  if (typeof requestedDisplayOrder !== 'number' || !Number.isInteger(requestedDisplayOrder)) {
    return errorResponse('display_order must be an integer.', 400);
  }
  const displayOrder = requestedDisplayOrder;
  const { data: matchingOrder, error: orderLookupError } = await auth.supabase.from('media_items')
    .select('id,title')
    .eq('display_order', displayOrder)
    .neq('id', id)
    .limit(1);
  if (orderLookupError) return errorResponse(`Unable to verify media display order: ${orderLookupError.message}`, 500);
  if (matchingOrder?.length) {
    return errorResponse(
      `This display order number is already taken by "${matchingOrder[0].title}". Please choose another number.`,
      409,
    );
  }

  const mediaType = body.media_type === undefined ? current.media_type : body.media_type;
  if (mediaType !== 'photo' && mediaType !== 'video') return errorResponse('media_type must be either photo or video.', 400);
  if (body.audience_tag !== undefined && !isAudienceTag(body.audience_tag)) {
    return errorResponse('audience_tag must be one of the supported audience tags.', 400);
  }
  const previousObjectKey = objectKeyFromMetadata(env, current.r2_object_key, 'media');
  const removingStoredPhoto = mediaType === 'video' || body.media_file_base64 !== undefined;
  if (current.r2_object_key && removingStoredPhoto && !previousObjectKey) {
    return errorResponse('Stored media R2 object key is invalid; refusing to update metadata without safe cleanup.', 500);
  }
  const updates: Record<string, unknown> = { media_type: mediaType };
  if (body.audience_tag !== undefined) updates.audience_tag = body.audience_tag;
  for (const [field, maxLength] of [['title', 300], ['caption', 5000], ['alt_text', 1000], ['cover_image_url', 2048]] as const) {
    if (body[field] === undefined) continue;
    const value = field === 'title' ? requiredString(body[field], field, maxLength) : optionalString(body[field], field, maxLength);
    if (isResponse(value)) return value;
    updates[field] = value;
  }
  if (body.is_published !== undefined) {
    if (typeof body.is_published !== 'boolean') return errorResponse('is_published must be a boolean.', 400);
    updates.is_published = body.is_published;
  }
  updates.display_order = displayOrder;

  let youtube: ReturnType<typeof safeYouTube> = null;
  if (mediaType === 'video') {
    youtube = safeYouTube(body.youtube_url === undefined ? current.youtube_url : body.youtube_url);
    if (!youtube) return errorResponse('A valid YouTube URL is required for video entries.', 400);
    updates.youtube_url = youtube.url;
    updates.youtube_video_id = youtube.id;
    updates.media_url = null;
    updates.r2_object_key = null;
  } else {
    updates.youtube_url = null;
    updates.youtube_video_id = null;
  }

  let newObjectKey: string | null = null;
  let newCoverObject: { key: string; url: string } | null = null;
  if (body.cover_file_base64 !== undefined) {
    const image = decodeImage(body.cover_file_base64, MAX_MEDIA_BYTES);
    if (isResponse(image)) return image;
    const upload = await uploadToR2(env, image, 'media');
    if (isResponse(upload)) return upload;
    newCoverObject = upload;
    updates.cover_image_url = upload.url;
  }

  if (mediaType === 'photo' && body.media_file_base64 !== undefined) {
    const image = decodeImage(body.media_file_base64, MAX_MEDIA_BYTES);
    if (isResponse(image)) {
      if (newCoverObject) {
        try { await deleteFromR2(env, newCoverObject.key, 'media'); } catch (cleanupError) {
          console.error('[Worker Media Cover Cleanup Error]', cleanupError);
        }
      }
      return image;
    }

    const upload = await uploadToR2(env, image, 'media');
    if (isResponse(upload)) {
      if (newCoverObject) {
        try { await deleteFromR2(env, newCoverObject.key, 'media'); } catch (cleanupError) {
          console.error('[Worker Media Cover Cleanup Error]', cleanupError);
        }
      }
      return upload;
    }
    newObjectKey = upload.key;
    updates.r2_object_key = upload.key;
    updates.media_url = upload.url;
  } else if (mediaType === 'photo') {
    const mediaUrl = body.media_url === undefined ? current.media_url : optionalString(body.media_url, 'media_url', 2048);
    if (isResponse(mediaUrl)) {
      if (newCoverObject) {
        try { await deleteFromR2(env, newCoverObject.key, 'media'); } catch (cleanupError) {
          console.error('[Worker Media Cover Cleanup Error]', cleanupError);
        }
      }
      return mediaUrl;
    }
    updates.media_url = mediaUrl;
    updates.r2_object_key = current.media_type === 'photo' ? current.r2_object_key : null;
  }

  const { data: saved, error } = await auth.supabase.from('media_items').update(updates).eq('id', id).select().maybeSingle();
  if (error) {
    const orphaned: string[] = [];
    for (const fileKey of [newObjectKey, newCoverObject?.key || null]) {
      if (!fileKey) continue;
      try {
        await deleteFromR2(env, fileKey, 'media');
      } catch {
        orphaned.push(fileKey);
      }
    }
    if (orphaned.length) {
      return json({
        error: `Failed to update media item: ${error.message}`,
        orphaned_object_keys: orphaned,
      }, 502);
    }
    return errorResponse(`Failed to update media item: ${error.message}`, 500);
  }
  if (!saved) {
    const orphaned: string[] = [];
    for (const fileKey of [newObjectKey, newCoverObject?.key || null]) {
      if (!fileKey) continue;
      try {
        await deleteFromR2(env, fileKey, 'media');
      } catch {
        orphaned.push(fileKey);
      }
    }
    if (orphaned.length) {
      return json({
        error: 'Media item disappeared before its update completed.',
        orphaned_object_keys: orphaned,
      }, 502);
    }
    return errorResponse('Media item not found.', 404);
  }

  const previousKey = previousObjectKey;
  if (previousKey && previousKey !== newObjectKey && (mediaType === 'video' || newObjectKey)) {
    try {
      await deleteFromR2(env, previousKey, 'media');
    } catch (cleanupError) {
      return json({ error: 'Media metadata was updated, but its previous R2 object could not be removed.', storage_error: messageOf(cleanupError), orphaned_object_key: previousKey }, 502);
    }
  }
  return json(saved);
};

const deleteMedia = async (request: Request, env: Env, id: string): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'admin');
  if (isResponse(auth)) return auth;
  const { data: item, error: readError } = await auth.supabase
    .from('media_items')
    .select('id,r2_object_key,cover_image_url')
    .eq('id', id)
    .maybeSingle();
  if (readError) return errorResponse(`Unable to load media item: ${readError.message}`, 500);
  if (!item) return errorResponse('Media item not found.', 404);
  const objectKey = item.r2_object_key ? objectKeyFromMetadata(env, item.r2_object_key, 'media') : null;
  if (item.r2_object_key && !objectKey) return errorResponse('Stored media R2 object key is invalid; refusing to delete the row.', 500);
  const coverKey = item.cover_image_url ? objectKeyFromMetadata(env, item.cover_image_url, 'media') : null;
  if (item.cover_image_url && !coverKey) {
    return errorResponse('Stored media cover R2 object key is invalid; refusing to delete the row.', 500);
  }

  const keys = [...new Set([objectKey, coverKey].filter((key): key is string => Boolean(key)))];
  if (keys.length) {
    const [objectReferences, coverReferences] = await Promise.all([
      auth.supabase.from('media_items').select('id,r2_object_key').limit(1000),
      auth.supabase.from('media_items').select('id,cover_image_url').limit(1000),
    ]);
    if (objectReferences.error || coverReferences.error) {
      return errorResponse('Unable to verify whether the media files are still shared.', 500);
    }
    for (const key of keys) {
      const shared = [
        ...(objectReferences.data || []).filter((row: { id: string }) => row.id !== id),
        ...(coverReferences.data || []).filter((row: { id: string }) => row.id !== id),
      ].some((row: { r2_object_key?: string; cover_image_url?: string }) =>
        objectKeyFromMetadata(env, row.r2_object_key, 'media') === key ||
        objectKeyFromMetadata(env, row.cover_image_url, 'media') === key,
      );
      if (shared) {
        return errorResponse('A media file is shared by another record and will not be deleted.', 409);
      }
    }
  }

  for (const key of keys) {
    try {
      await deleteFromR2(env, key, 'media');
    } catch (deleteError) {
      return json({ error: 'Unable to remove a media object; the media record was not deleted.', storage_error: messageOf(deleteError), object_key: key }, 502);
    }
  }

  const { error } = await auth.supabase.from('media_items').delete().eq('id', id);
  if (error) {
    return json({
      error: keys.length
        ? `The media objects were removed, but its record could not be deleted: ${error.message}`
        : `Unable to delete media item: ${error.message}`,
      photo_removed: Boolean(keys.length),
      removed_object_keys: keys,
    }, 500);
  }
  return json({ success: true, message: 'Media item deleted.' });
};

const submitApplication = async (request: Request, env: Env): Promise<Response> => {
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  const supabase = getSupabaseClient(env, true, 'applications.submit');
  if (!supabase) return errorResponse('Application submission is unavailable because Supabase is not configured.', 503);

  const requiredFields = ['student_name', 'program_name'] as const;
  const fields: Record<string, string> = {};
  for (const field of requiredFields) {
    const value = requiredString(body[field], field.replaceAll('_', ' '), field === 'program_name' ? 300 : 500);
    if (isResponse(value)) return value;
    fields[field] = value;
  }
  const gender = validateGender(body.gender);
  if (!gender.valid) return errorResponse(gender.error, 400);
  fields.gender = gender.value;
  if (body.privacy_consent !== true) return errorResponse('Privacy consent is required to process your application.', 400);

  const categoryFields = validateApplicationCategoryFields(body);
  if (!categoryFields.valid) return errorResponse(categoryFields.error, 400);
  fields.qualification = categoryFields.value.qualification;

  let applicationEmail: string;
  let applicationMobile: string;
  if (categoryFields.value.qualification_category === 'Student') {
    const contact = getApplicationPrimaryContact(categoryFields.value, { mobile: '', email: '' });
    if (!contact) return errorResponse('Valid parent contact details are required for Student applications.', 400);
    applicationEmail = contact.email;
    applicationMobile = contact.mobile;
  } else {
    const email = requiredString(body.email, 'email', 500);
    if (isResponse(email)) return email;
    const mobile = requiredString(body.mobile, 'mobile', 500);
    if (isResponse(mobile)) return mobile;
    applicationEmail = email;
    applicationMobile = mobile;
  }
  fields.email = normalizeContactEmail(applicationEmail);
  if (!isValidContactEmail(fields.email)) return errorResponse('A valid email address is required.', 400);
  const normalizedMobile = normalizeIndianMobileNumber(applicationMobile);
  if (!normalizedMobile || applicationMobile.length > 30) return errorResponse('Please provide a valid Indian mobile number.', 400);
  fields.mobile = normalizedMobile;

  const programId = body.program_id === undefined || body.program_id === null || body.program_id === '' ? null : body.program_id;
  if (programId !== null && (typeof programId !== 'string' || !validId(programId))) {
    return errorResponse('program_id must be a valid program ID.', 400);
  }
  const dateOfBirth = body.date_of_birth;
  if (typeof dateOfBirth !== 'string' || dateOfBirth.trim() === '') {
    return errorResponse('Please enter your Date of Birth.', 400);
  }
  const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)
    ? Date.parse(`${dateOfBirth}T00:00:00.000Z`)
    : Number.NaN;
  if (!Number.isFinite(parsedDate) || new Date(parsedDate).toISOString().slice(0, 10) !== dateOfBirth) {
    return errorResponse('date_of_birth must be a valid date in YYYY-MM-DD format.', 400);
  }
  const address = optionalString(body.address, 'address', 3000);
  const message = optionalString(body.message, 'message', 5000);
  if (isResponse(address)) return address;
  if (isResponse(message)) return message;

  const photo = decodeImage(body.photo_base64, MAX_PASSPORT_BYTES);
  if (isResponse(photo)) return photo;
  const declaredMime = body.photo_mime_type;
  if (declaredMime !== undefined && declaredMime !== photo.mime) return errorResponse('Photo MIME type does not match the uploaded image.', 400);
  const upload = await uploadToR2(env, photo, 'applications');
  if (isResponse(upload)) return upload;

  const applicationId = crypto.randomUUID();
  const now = new Date().toISOString();
  const application = {
    id: applicationId,
    ...fields,
    ...categoryFields.value,
    program_id: programId,
    date_of_birth: dateOfBirth,
    address,
    photo_object_key: upload.key,
    photo_data_url: body.photo_base64,
    message,
    status: 'Pending',
    privacy_consent: true,
    created_at: now,
    updated_at: now,
  };

  const { data: insertedApplication, error: insertError } = await supabase
    .from('applications')
    .insert(application)
    .select('application_reference')
    .single();
  if (insertError || !insertedApplication) {
    try {
      await deleteFromR2(env, upload.key, 'applications');
    } catch (cleanupError) {
      return json({ error: `Failed to record application in database: ${insertError?.message || 'No inserted application was returned.'}`, cleanup_error: messageOf(cleanupError), orphaned_object_key: upload.key }, 502);
    }
    return errorResponse('Failed to record application in database. Please try again.', 500);
  }

  const applicationReference = insertedApplication.application_reference;
  const notificationRows = [
    {
      id: crypto.randomUUID(),
      application_id: applicationId,
      notification_type: 'student_confirmation',
      recipient_email: fields.email,
      status: 'Pending',
      created_at: now,
    },
    {
      id: crypto.randomUUID(),
      application_id: applicationId,
      notification_type: 'staff_notification',
      recipient_email: env.APPLICATION_NOTIFICATION_EMAIL || 'uptrendsinstitute@gmail.com',
      status: 'Pending',
      created_at: now,
    },
  ];
  const notificationResult = await withApplicationErasureWriteLease(
    supabase,
    applicationId,
    async () => {
  let applicationNotificationQueueAvailable = false;
  let applicationNotificationQueueErrorCode: string | undefined;
  try {
    const { error } = await supabase.from('application_notifications').insert(notificationRows);
    applicationNotificationQueueAvailable = !error;
    applicationNotificationQueueErrorCode = error?.code;
  } catch {
    applicationNotificationQueueErrorCode = 'request_failed';
  }
  if (!applicationNotificationQueueAvailable) {
    console.error('Application was saved but notification tracking could not be queued.', {
      operation: 'applications.submit.notification_queue',
      error_code: applicationNotificationQueueErrorCode || 'database_query_failed',
    });
  }

  const [studentEmail, academyEmail] = await Promise.all([sendEmail(env, {
    to: fields.email,
    subject: "Application Received — Uptrend's English Academy",
    templateKey: 'application_applicant',
    content: {
      title: 'Application Received',
      greeting: fields.student_name,
      paragraphs: [
        `Thank you for applying to Uptrend's English Academy for ${fields.program_name}.`,
        'Your application has been received and is awaiting review by our team.',
      ],
      status: 'Awaiting review',
      actionMessage: 'Our admissions team will review your application and contact you with the next steps.',
      referenceNumber: applicationReference,
      details: [
        { label: 'Program', value: fields.program_name },
        { label: 'Gender', value: fields.gender },
        { label: 'Application Reference', value: applicationReference },
      ],
    },
    idempotencyKey: `application-student-confirmation-${applicationId}`,
  }), sendEmail(env, {
    to: env.APPLICATION_NOTIFICATION_EMAIL || 'uptrendsinstitute@gmail.com',
    subject: `New Student Application — ${fields.student_name}`,
    templateKey: 'application_staff',
    content: {
      title: 'New Student Application Received',
      paragraphs: ['A new student application has been submitted for review.'],
      status: 'Pending',
      actionMessage: 'Please review this submission in the Admin Portal.',
      referenceNumber: applicationReference,
      details: [
        { label: 'Student', value: fields.student_name },
        { label: 'Gender', value: fields.gender },
        { label: 'Program', value: fields.program_name },
        { label: 'Mobile', value: fields.mobile },
        { label: 'Email', value: fields.email },
        { label: 'Qualification', value: fields.qualification },
        { label: 'Reference', value: applicationReference },
      ],
    },
    idempotencyKey: `application-staff-notification-${applicationId}`,
  })]);

  const emailResults = [studentEmail, academyEmail];
  for (const [index, result] of emailResults.entries()) {
    const row = notificationRows[index];
    if (!result.success) {
      console.error('Application notification delivery failed.', {
        operation: `applications.submit.${row.notification_type}`,
        error: result.error || 'Resend did not confirm delivery.',
      });
    }
    if (!applicationNotificationQueueAvailable) continue;
    try {
      const { error: updateError } = await supabase.from('application_notifications').update({
        status: result.success ? 'Sent' : 'Failed',
        provider_message_id: result.provider_message_id,
        error_message: result.error || null,
        sent_at: result.success ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
      }).eq('id', row.id);
      if (updateError) throw updateError;
    } catch (error) {
      console.error('Application notification result could not be recorded.', {
        operation: 'applications.submit.notification_update',
        notification_type: row.notification_type,
        error_code: (error as { code?: string }).code || 'request_failed',
      });
    }
  }
      return null;
    },
  );
  if (isResponse(notificationResult)) {
    console.error('Application emails were not sent because its deletion workflow is active.', {
      operation: 'applications.submit.erasure_guard',
      status: notificationResult.status,
    });
  }

  return contactAcknowledgement();
};

const submitDemoClassRequest = async (request: Request, env: Env): Promise<Response> => {
  const body = await parseJson(request);
  if (isResponse(body)) return body;

  const validation = validateDemoClassRequest(body);
  if (!validation.valid) return errorResponse(validation.error, 400);

  const supabase = getSupabaseClient(env, true, 'demo_class_requests.submit');
  if (!supabase) return errorResponse('Demo class requests are unavailable because Supabase is not configured.', 503);

  const requestRecord = {
    ...validation.value,
    email: normalizeContactEmail(validation.value.email),
    mobile: normalizeIndianMobileNumber(validation.value.mobile),
  };
  if (!requestRecord.mobile || !isValidContactEmail(requestRecord.email)) {
    return errorResponse('Enter a valid email address and Indian mobile number.', 400);
  }

  const { data: saved, error: insertError } = await supabase
    .from('demo_class_requests')
    .insert({
      ...requestRecord,
      status: 'Pending',
    })
    .select('id')
    .single();
  if (insertError || !saved) {
    logDemoClassInsertFailure(insertError, saved);
    return errorResponse('Unable to save the demo class request. Please try again.', 500);
  }

  const { full_name, email, program_name, educational_qualification } = requestRecord;
  const requestDate = new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(new Date());
  const internalEmail = env.APPLICATION_NOTIFICATION_EMAIL || 'uptrendsinstitute@gmail.com';
  await sendRequestEmails(env, [
    {
      notification_type: 'applicant_confirmation',
      recipient_email: email,
      subject: "Demo Class Request Received — Uptrend's English Academy",
      templateKey: 'demo_applicant',
      content: {
        title: 'Free Demo Class Request Received',
        greeting: full_name,
        paragraphs: ['Thank you for requesting a free demo class at Uptrend\'s English Academy.'],
        status: 'Pending',
        actionMessage: 'Our team will contact you soon to discuss the demo class schedule and next steps.',
        details: [
          { label: 'Program', value: program_name },
          { label: 'Gender', value: requestRecord.gender },
          { label: 'Qualification / Course', value: educational_qualification },
          { label: 'Request Date', value: requestDate },
        ],
      },
    },
    {
      notification_type: 'academy_notification',
      recipient_email: internalEmail,
      subject: `New Demo Class Request — ${full_name}`,
      templateKey: 'demo_staff',
      content: {
        title: 'New Free Demo Class Request',
        paragraphs: ['A new free demo class request has been received.'],
        status: 'Pending',
        actionMessage: 'Please follow up with the applicant to arrange the free demo class.',
        details: demoClassRequestEmailDetails(requestRecord, requestDate),
      },
    },
  ]);

  return contactAcknowledgement();
};

const submitCallback = async (request: Request, env: Env): Promise<Response> => {
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  if (body.consent !== true) return errorResponse('Consent is required to submit this request.', 400);
  const gender = validateGender(body.gender);
  if (!gender.valid) return errorResponse(gender.error, 400);
  const supabase = getSupabaseClient(env, true, 'callbacks.submit');
  if (!supabase) return errorResponse('Callback requests are unavailable because Supabase is not configured.', 503);

  const fullName = requiredString(body.full_name, 'Full name', 300);
  const mobile = requiredString(body.mobile, 'Mobile number', 30);
  const preferredTime = requiredString(body.preferred_contact_time, 'Preferred contact time', 20);
  if (isResponse(fullName)) return fullName;
  if (isResponse(mobile)) return mobile;
  if (isResponse(preferredTime)) return preferredTime;
  if (!['Morning', 'Afternoon', 'Evening'].includes(preferredTime)) return errorResponse('Preferred contact time must be Morning, Afternoon, or Evening.', 400);
  const normalizedMobile = normalizeIndianMobileNumber(mobile);
  if (!normalizedMobile) return errorResponse('Please provide a valid Indian mobile number.', 400);
  const email = optionalString(body.email, 'email', 320);
  const programName = optionalString(body.program_name, 'program name', 300);
  const message = optionalString(body.message, 'message', 5000);
  if (isResponse(email)) return email;
  if (isResponse(programName)) return programName;
  if (isResponse(message)) return message;
  if (email && !isValidContactEmail(email)) return errorResponse('Please provide a valid email address.', 400);
  const normalizedEmail = email ? normalizeContactEmail(email) : null;

  const requestData = {
    full_name: fullName,
    mobile: normalizedMobile,
    email: normalizedEmail,
    gender: gender.value,
    program_name: programName || 'General Inquiry',
    preferred_contact_time: preferredTime,
    message,
    consent: true,
  };
  const record = {
    ...requestData,
    status: 'Pending',
  };
  const { data: saved, error } = await supabase
    .from('callback_requests')
    .insert(record)
    .select('id')
    .single();
  if (error || !saved) {
    logCallbackInsertFailure(error, saved);
    return errorResponse('Failed to record callback request. Please try again.', 500);
  }

  await sendRequestEmails(env, [{
    notification_type: 'academy_notification',
    recipient_email: env.APPLICATION_NOTIFICATION_EMAIL || 'uptrendsinstitute@gmail.com',
    subject: `New Callback Request — ${fullName} (${preferredTime})`,
    templateKey: 'callback_staff',
    content: {
      title: 'New Callback Request',
      paragraphs: ['A new callback request has been received.'],
      status: 'Pending',
      actionMessage: `Please contact the applicant during their preferred ${preferredTime.toLowerCase()} time window.`,
      details: submittedFormDetails(requestData),
    },
  }]);
  return contactAcknowledgement();
};

type OfficialEmailAttemptAction = 'approval' | 'resend_official_pdf';

const recordApprovalEmailDelivery = async (
  supabase: SupabaseClient,
  env: Env,
  input: {
    applicationId: string;
    applicationReference: string;
    studentId: string;
    requestId: string;
    actorId: string;
    actionType: OfficialEmailAttemptAction;
    email: ApprovalEmail;
  },
): Promise<Response> => {
  const { data: existingAttempt, error: existingAttemptError } = await supabase
    .from('official_document_email_attempts')
    .select('application_id,action_type,result,failure_code')
    .eq('id', input.requestId)
    .maybeSingle();
  if (existingAttemptError) {
    return errorResponse('Unable to verify this Official PDF email request.', 503);
  }
  if (existingAttempt && (
    existingAttempt.application_id !== input.applicationId ||
    existingAttempt.action_type !== input.actionType
  )) {
    return errorResponse('This email request ID has already been used for a different operation.', 409);
  }

  if (!existingAttempt) {
    const { error: attemptInsertError } = await supabase
      .from('official_document_email_attempts')
      .insert({
        id: input.requestId,
        application_id: input.applicationId,
        recipient_email: input.email.to,
        action_type: input.actionType,
        attempted_by: input.actorId,
      });
    if (attemptInsertError && attemptInsertError.code !== '23505') {
      console.error('Unable to record the Official PDF email attempt.', {
        operation: 'applications.approve.email_attempt',
        error_code: attemptInsertError.code || 'database_query_failed',
      });
      return errorResponse('The Official PDF email attempt could not be recorded, so no email was sent.', 503);
    }
    if (attemptInsertError) {
      return errorResponse('This Official PDF email request is already being processed.', 409);
    }
  } else if (existingAttempt.result === 'pending') {
    return errorResponse('This Official PDF email request is already being processed.', 409);
  } else {
    if (existingAttempt.result === 'success') {
      return json({
        success: true,
        message: 'Official Admission Approval PDF sent successfully.',
        email_status: 'Sent with official PDF attachment',
        pdf_attached: true,
        application_status: 'Accepted',
        approval_completed: true,
        attempt_id: input.requestId,
        replayed_request: true,
      });
    }
    const failure = typeof existingAttempt.failure_code === 'string'
      ? existingAttempt.failure_code
      : 'Email delivery was not confirmed.';
    return json({
      success: false,
      error: failure,
      email_status: 'Failed',
      email_delivered: false,
      application_status: 'Accepted',
      approval_completed: true,
      attempt_id: input.requestId,
      replayed_request: true,
    }, 502);
  }

  const emailResult = await sendEmail(env, {
    ...input.email,
    templateKey: 'admission_approved',
    idempotencyKey: `official-approval-${input.requestId}`,
  });
  const { error: attemptUpdateError } = await supabase
    .from('official_document_email_attempts')
    .update({
      result: emailResult.success ? 'success' : 'failure',
      failure_code: emailResult.success ? null : emailResult.error || 'Email delivery was not confirmed.',
      completed_at: new Date().toISOString(),
    })
    .eq('id', input.requestId);
  if (attemptUpdateError) {
    console.error('Unable to record the Official PDF email result.', {
      operation: 'applications.approve.email_attempt_result',
      error_code: attemptUpdateError.code || 'database_query_failed',
    });
    return json({
      success: false,
      error: emailResult.success
        ? 'The email provider accepted the message, but its delivery result could not be recorded.'
        : `Email delivery failed: ${emailResult.error || 'Email provider did not confirm delivery.'} The attempt result could not be recorded.`,
      email_status: emailResult.success ? 'Sent' : 'Failed',
      email_delivered: emailResult.success,
      application_status: 'Accepted',
      approval_completed: true,
      attempt_id: input.requestId,
    }, 503);
  }

  if (input.actionType === 'approval') {
    const notificationUpdate = {
      status: emailResult.success ? 'Sent' : 'Failed',
      provider_message_id: emailResult.provider_message_id,
      error_message: emailResult.error || null,
      pdf_attached: emailResult.success,
      sent_at: emailResult.success ? new Date().toISOString() : null,
      updated_at: new Date().toISOString(),
    };
    const { data: previousNotification, error: previousNotificationError } = await supabase
      .from('application_notifications')
      .select('id')
      .eq('application_id', input.applicationId)
      .eq('notification_type', 'student_approval')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (previousNotificationError) {
      console.error('Unable to read the prior application approval notification.', {
        operation: 'applications.approve.email_notification_read',
        error_code: previousNotificationError.code || 'database_query_failed',
      });
    } else {
      const notificationWrite = previousNotification?.id
        ? await supabase.from('application_notifications')
          .update(notificationUpdate)
          .eq('id', previousNotification.id)
        : await supabase.from('application_notifications').insert({
          application_id: input.applicationId,
          notification_type: 'student_approval',
          recipient_email: input.email.to,
          ...notificationUpdate,
        });
      if (notificationWrite.error) {
        console.error('Approval email delivery result could not update the notification summary.', {
          operation: 'applications.approve.email_notification_write',
          error_code: notificationWrite.error.code || 'database_query_failed',
        });
      }
    }
  }

  if (!emailResult.success) {
    return json({
      success: false,
      error: `Email delivery failed: ${emailResult.error || 'Email provider did not confirm delivery.'}`,
      email_status: 'Failed',
      email_delivered: false,
      application_status: 'Accepted',
      approval_completed: true,
      attempt_id: input.requestId,
    }, 502);
  }

  return json({
    success: true,
    message: 'Official Admission Approval PDF sent successfully.',
    email_status: 'Sent with official PDF attachment',
    pdf_attached: true,
    application_status: 'Accepted',
    approval_completed: true,
    application_reference: input.applicationReference,
    student_id: input.studentId,
    attempt_id: input.requestId,
  });
};

const approveApplication = async (request: Request, env: Env): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'staff');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  const applicationId = requiredString(body.application_id, 'Application ID', 64);
  if (isResponse(applicationId)) return applicationId;
  if (!validId(applicationId)) return errorResponse('Application ID must be a valid UUID.', 400);
  const requestId = officialEmailSendRequestId(request, body);
  if (isResponse(requestId)) return requestId;

  const approverName = optionalString(body.approved_by_name, 'approved_by_name', 300);
  if (isResponse(approverName)) return approverName;
  const { data: currentApplication, error: applicationReadError } = await auth.supabase
    .from('applications')
    .select('id,status,email')
    .eq('id', applicationId)
    .maybeSingle();
  if (applicationReadError) {
    return errorResponse('Unable to load the application for approval or PDF email.', 503);
  }
  if (!currentApplication) return errorResponse('Application not found.', 404);

  let application: Record<string, unknown> | null = null;
  let issuance: Record<string, unknown> | null = null;
  if (currentApplication.status === 'Pending') {
    if (!isValidJoiningInformationDraft(body.joining_information)) {
      return errorResponse('Joining information is required to approve an application.', 400);
    }
    const joiningInformation: JoiningInformationSettings = {
      joiningDate: body.joining_information.joiningDate.trim(),
      classSchedule: body.joining_information.classSchedule.trim(),
      classTimings: body.joining_information.classTimings.trim(),
      venue: body.joining_information.venue.trim(),
    };
    if (!isValidJoiningInformation(joiningInformation)) {
      const firstError = Object.values(getJoiningInformationErrors(joiningInformation))[0];
      return errorResponse(firstError || 'Complete all joining information before approving.', 400);
    }
    const { data: savedApplication, error: saveError } = await auth.supabase
      .from('applications')
      .update({ joining_information: joiningInformation })
      .eq('id', applicationId)
      .eq('status', 'Pending')
      .select('id')
      .maybeSingle();
    if (saveError) {
      console.error('Unable to persist joining information before approval.', {
        operation: 'applications.approve.joining_information',
        error_code: saveError.code || 'database_query_failed',
      });
      return errorResponse('Joining information could not be saved; the application was not approved.', 500);
    }
    if (savedApplication) {
      const { data: approvalResult, error: approvalError } = await auth.supabase.rpc(
        'approve_application_with_official_snapshot',
        {
          p_application_id: applicationId,
          p_approver_id: auth.profile.id,
          p_approver_name: approverName || auth.profile.full_name || 'Authorized Staff',
          p_joining_information: joiningInformation,
        },
      );
      if (approvalError || !approvalResult || typeof approvalResult !== 'object') {
        console.error('Unable to atomically approve application and snapshot its document.', {
          operation: 'applications.approve.official_snapshot',
          error_code: approvalError?.code || 'invalid_response',
        });
        return errorResponse('The application could not be approved and its official document snapshot was not created.', 500);
      }
      const result = approvalResult as {
        application?: Record<string, unknown>;
        issuance?: Record<string, unknown>;
      };
      application = result.application || null;
      issuance = result.issuance || null;
    }
  }

  if (!issuance) {
    const { data: approvedIssuance, error: issuanceError } = await auth.supabase
      .from('official_document_issuances')
      .select('id,application_id,application_reference,student_id,snapshot,pdf_object_key,status,version_number,issuance_type')
      .eq('application_id', applicationId)
      .eq('issuance_type', 'approval')
      .order('version_number', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (issuanceError) {
      return errorResponse('Unable to load the approved Official PDF snapshot.', 503);
    }
    if (!approvedIssuance) {
      return currentApplication.status === 'Pending'
        ? errorResponse('The application is no longer pending or available for approval.', 409)
        : errorResponse('No approved Official PDF snapshot is available for this application.', 409);
    }
    issuance = approvedIssuance;
  }

  if (!application && issuance.snapshot && typeof issuance.snapshot === 'object' && !Array.isArray(issuance.snapshot)) {
    const snapshotApplication = (issuance.snapshot as Record<string, unknown>).application;
    if (snapshotApplication && typeof snapshotApplication === 'object' && !Array.isArray(snapshotApplication)) {
      application = snapshotApplication as Record<string, unknown>;
    }
  }
  application = application || {};
  if (typeof application.student_name !== 'string' ||
    typeof application.email !== 'string' ||
    typeof application.application_reference !== 'string' ||
    typeof application.student_id !== 'string' ||
    typeof issuance.id !== 'string' ||
    typeof issuance.snapshot !== 'object' ||
    issuance.snapshot === null) {
    return errorResponse('The official document snapshot returned incomplete application data.', 500);
  }
  const { data: acceptedApplication, error: acceptanceError } = await auth.supabase
    .from('applications')
    .update({
      status: 'Accepted',
      approved_by_user_id: auth.profile.id,
      approved_by_name: approverName || auth.profile.full_name || 'Authorized Staff',
      approved_at: new Date().toISOString(),
    })
    .eq('id', applicationId)
    .select('id,status')
    .maybeSingle();
  if (acceptanceError) {
    console.error('Unable to persist the application approval status.', {
      operation: 'applications.approve.status_update',
      error_code: acceptanceError.code || 'database_query_failed',
    });
    return errorResponse('The application status could not be saved as Accepted; no Official PDF email was sent.', 500);
  }
  if (!acceptedApplication || acceptedApplication.status !== 'Accepted') {
    return errorResponse('The application status could not be confirmed as Accepted; no Official PDF email was sent.', 409);
  }

  const pdfBytes = await ensureIssuedOfficialPdf(
    auth.supabase,
    env,
    issuance,
    issuance.snapshot,
    applicationId,
  );
  if (isResponse(pdfBytes)) {
    const failure = await pdfBytes.json().catch(() => null) as { error?: string } | null;
    return json({
      error: failure?.error || 'The Official PDF could not be generated.',
      application_status: 'Accepted',
      approval_completed: true,
    }, pdfBytes.status);
  }
  const approvalEmail = buildApprovalEmail(issuance.snapshot, pdfBytes);
  if (isResponse(approvalEmail)) {
    const failure = await approvalEmail.json().catch(() => null) as { error?: string } | null;
    return json({
      error: failure?.error || 'The approval email could not be prepared.',
      application_status: 'Accepted',
      approval_completed: true,
    }, approvalEmail.status);
  }
  return withApplicationErasureWriteLease(
    auth.supabase,
    applicationId,
    () => recordApprovalEmailDelivery(auth.supabase, env, {
      applicationId,
      applicationReference: application.application_reference as string,
      studentId: application.student_id as string,
      requestId,
      actorId: auth.profile.id,
      actionType: 'approval',
      email: approvalEmail,
    }),
  );
};

const resendOfficialApprovalPdf = async (
  request: Request,
  env: Env,
  applicationId: string,
): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'staff');
  if (isResponse(auth)) return auth;
  if (!validId(applicationId)) return errorResponse('Application ID must be a valid UUID.', 400);
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  const requestId = officialEmailSendRequestId(request, body);
  if (isResponse(requestId)) return requestId;

  return withApplicationErasureWriteLease(auth.supabase, applicationId, async () => {
    const { data: application, error: applicationError } = await auth.supabase
      .from('applications')
      .select('id,status,email')
      .eq('id', applicationId)
      .maybeSingle();
    if (applicationError) {
      console.error('Unable to load the application for official PDF resend.', {
        operation: 'applications.official_pdf_resend.application_read',
        error_code: applicationError.code || 'database_query_failed',
      });
      return errorResponse('Unable to load this application for PDF resend.', 503);
    }
    if (!application) return errorResponse('Application not found.', 404);
    if (application.status !== 'Accepted') {
      return errorResponse('The Official PDF can only be resent for an approved application.', 409);
    }
    if (typeof application.email !== 'string' || !application.email.trim()) {
      return errorResponse('This application has no registered email address.', 422);
    }
    const recipientEmail = application.email.trim();

    const { data: issuance, error: issuanceError } = await auth.supabase
      .from('official_document_issuances')
      .select('snapshot')
      .eq('application_id', applicationId)
      .eq('issuance_type', 'approval')
      .order('version_number', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (issuanceError) {
      console.error('Unable to load the approved document snapshot for resend.', {
        operation: 'applications.official_pdf_resend.issuance_read',
        error_code: issuanceError.code || 'database_query_failed',
      });
      return errorResponse('Unable to load the approved document for resend.', 503);
    }
    if (!issuance?.snapshot || typeof issuance.snapshot !== 'object' || Array.isArray(issuance.snapshot)) {
      return errorResponse('No approved official document is available to resend.', 404);
    }

    const settings = await loadOfficialDocumentSettings(auth.supabase);
    if (isResponse(settings)) return settings;
    const sourceSnapshot = issuance.snapshot as Record<string, unknown>;
    const sourceApplication = sourceSnapshot.application;
    if (!sourceApplication || typeof sourceApplication !== 'object' || Array.isArray(sourceApplication)) {
      return errorResponse('The approved document snapshot is incomplete.', 500);
    }
    const resendSnapshot = {
      ...sourceSnapshot,
      document_settings: settings,
      application: {
        ...(sourceApplication as Record<string, unknown>),
        email: recipientEmail,
      },
    };
    const pdfBytes = await generatePdfFromSnapshot(env, resendSnapshot);
    if (isResponse(pdfBytes)) return pdfBytes;
    const approvalEmail = buildApprovalEmail(resendSnapshot, pdfBytes);
    if (isResponse(approvalEmail)) return approvalEmail;

    return recordApprovalEmailDelivery(auth.supabase, env, {
      applicationId,
      applicationReference: String((sourceApplication as Record<string, unknown>).application_reference || ''),
      studentId: String((sourceApplication as Record<string, unknown>).student_id || ''),
      requestId,
      actorId: auth.profile.id,
      actionType: 'resend_official_pdf',
      email: approvalEmail,
    });
  });
};

const updateProfile = async (request: Request, env: Env, id: string): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  const updates: Record<string, unknown> = {};
  if (body.role !== undefined) {
    if (!['staff', 'admin', 'super_admin'].includes(String(body.role))) return errorResponse('role must be staff, admin, or super_admin.', 400);
    updates.role = body.role;
  }
  if (body.is_active !== undefined) {
    if (typeof body.is_active !== 'boolean') return errorResponse('is_active must be a boolean.', 400);
    updates.is_active = body.is_active;
  }
  if (!Object.keys(updates).length) return errorResponse('role or is_active is required.', 400);
  if (id === auth.profile.id && updates.role !== undefined) return errorResponse('Cannot change your own role.', 400);
  if (id === auth.profile.id && updates.is_active === false) return errorResponse('Cannot deactivate your own super admin account.', 400);

  const { data, error } = await auth.supabase.from('admin_profiles')
    .update({ ...updates, updated_at: new Date().toISOString() })
    .eq('id', id).select(READ_COLUMNS.profiles).maybeSingle();
  if (error) return errorResponse(`Failed to update admin profile: ${error.message}`, 500);
  return data ? json(data) : errorResponse('Admin profile not found.', 404);
};

const sendProfilePasswordRecovery = async (
  request: Request,
  env: Env,
  profileId: string,
): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;

  const { data: targetProfile, error: profileError } = await auth.supabase
    .from('admin_profiles')
    .select('id, role')
    .eq('id', profileId)
    .maybeSingle();
  if (profileError) return errorResponse('Unable to verify the selected account.', 500);
  if (!targetProfile) return errorResponse('Staff or Admin account not found.', 404);
  if (targetProfile.role !== 'staff' && targetProfile.role !== 'admin') {
    return errorResponse('Password recovery can only be initiated for Staff or Admin accounts.', 400);
  }

  const { data: authUserData, error: authUserError } =
    await auth.supabase.auth.admin.getUserById(profileId);
  const registeredEmail = authUserData.user?.email;
  if (authUserError || authUserData.user?.id !== profileId || !registeredEmail) {
    return errorResponse('Unable to retrieve the registered authentication email for this account.', 502);
  }

  try {
    const { error: recoveryError } = await auth.supabase.auth.resetPasswordForEmail(
      registeredEmail,
      { redirectTo: ADMIN_PASSWORD_RECOVERY_URL },
    );
    if (recoveryError) {
      return errorResponse(`Failed to send the password recovery email: ${recoveryError.message}`, 502);
    }
    return json({ success: true });
  } catch (error) {
    return errorResponse(`Failed to send the password recovery email: ${messageOf(error)}`, 502);
  }
};

type ApplicationErasureJob = {
  job_id: string;
  application_id: string;
  status: 'storage_pending' | 'storage_failed' | 'database_failed' | 'completed';
  object_keys: string[];
};

const isApplicationErasureObjectKey = (applicationId: string, key: string): boolean => {
  if (!validId(applicationId)) return false;
  return /^applications\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/i.test(key) ||
    new RegExp(
      `^official-documents/${applicationId}\\.pdf$|^official-documents/${applicationId}/(?:v[0-9]+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|receipt(?:-v2)?-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\.pdf$`,
      'i',
    ).test(key);
};

const recordApplicationErasureFailure = async (
  supabase: SupabaseClient,
  jobId: string,
  errorCode: 'storage_listing_failed' | 'storage_cleanup_failed' | 'object_key_unverified' | 'database_finalize_failed',
  status: 'storage_failed' | 'database_failed',
): Promise<void> => {
  const { error } = await supabase.rpc('fail_application_erasure', {
    p_job_id: jobId,
    p_error_code: errorCode,
    p_status: status,
  });
  if (error) {
    console.error('Unable to persist application erasure failure state.', {
      operation: 'admin.applications.delete.failure_state',
      error_code: error.code || 'database_query_failed',
    });
  }
};

const deleteApplicationErasureObjects = async (
  bucket: NonNullable<Env['APPLICATION_MEDIA']>,
  applicationId: string,
  keys: string[],
): Promise<void> => {
  if (!bucket.get) throw new Error('R2 object verification is unavailable.');
  for (const key of keys) {
    if (!isApplicationErasureObjectKey(applicationId, key)) {
      throw new Error('An application storage key failed ownership validation.');
    }
    const existing = await bucket.get(key);
    if (existing) {
      if (existing.body) await existing.body.cancel();
      await bucket.delete(key);
    }
    const remaining = await bucket.get(key);
    if (remaining) {
      if (remaining.body) await remaining.body.cancel();
      throw new Error('An application storage object remains after deletion.');
    }
  }
};

const listApplicationErasureObjects = async (
  bucket: NonNullable<Env['APPLICATION_MEDIA']>,
  applicationId: string,
): Promise<string[]> => {
  const keys: string[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await bucket.list({
      prefix: `official-documents/${applicationId}/`,
      limit: 1000,
      ...(cursor ? { cursor } : {}),
    });
    for (const object of page.objects) {
      if (typeof object.key !== 'string') {
        throw new Error('R2 returned an invalid application storage key.');
      }
      keys.push(object.key);
    }
    if (!page.truncated) break;
    if (!page.cursor || cursors.has(page.cursor)) {
      throw new Error('R2 application storage listing did not provide a valid continuation cursor.');
    }
    cursors.add(page.cursor);
    cursor = page.cursor;
  } while (true);
  return keys;
};

const deleteApplication = async (request: Request, env: Env, id: string): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'admin');
  if (isResponse(auth)) return auth;

  const body = await parseJson(request);
  if (isResponse(body)) return body;
  if (body.confirmation !== 'DELETE') {
    return errorResponse('Type DELETE to confirm permanent application erasure.', 400);
  }

  const { data: started, error: startError } = await auth.supabase.rpc(
    'begin_application_erasure',
    { p_application_id: id, p_deleted_by: auth.profile.id },
  );
  if (startError) {
    if (startError.message.includes('application_erasure_admin_required')) {
      return errorResponse('Only active Admins and Super Admins can permanently delete applications.', 403);
    }
    if (startError.message.includes('application_erasure_dependency_conflict')) {
      return errorResponse(
        'Deletion is blocked because application history contains a cross-application reference. No files or records were deleted.',
        409,
      );
    }
    if (startError.message.includes('application_erasure_object_key_unverified')) {
      return errorResponse(
        'Deletion is blocked because an associated storage key could not be verified as exclusive to this application. No files or records were deleted.',
        409,
      );
    }
    if (startError.message.includes('application_erasure_photo_not_exclusive')) {
      return errorResponse(
        'The application photo cannot be verified as exclusive to this application. No files or records were deleted.',
        409,
      );
    }
    if (startError.message.includes('application_erasure_writes_active')) {
      return errorResponse('An application payment or document operation is still in progress. Retry deletion shortly.', 409);
    }
    if (startError.message.includes('application_erasure_in_progress')) {
      return errorResponse('Application deletion is already in progress. Retry to resume its cleanup.', 409);
    }
    console.error('Unable to start application erasure.', {
      operation: 'admin.applications.delete.begin',
      error_code: startError.code || 'database_query_failed',
    });
    return errorResponse('Unable to start permanent application erasure.', 500);
  }

  const startedJob = Array.isArray(started) ? started[0] as ApplicationErasureJob | undefined : undefined;
  if (!startedJob) return errorResponse('Application not found.', 404);
  if (!validId(startedJob.job_id)) {
    return errorResponse('The application cleanup job returned an invalid identifier.', 500);
  }
  if (!validId(startedJob.application_id) ||
    !['storage_pending', 'storage_failed', 'database_failed'].includes(startedJob.status) ||
    !Array.isArray(startedJob.object_keys) ||
    startedJob.object_keys.some((key) => typeof key !== 'string' ||
      !isApplicationErasureObjectKey(startedJob.application_id, key))) {
    await recordApplicationErasureFailure(
      auth.supabase,
      startedJob.job_id,
      'object_key_unverified',
      'storage_failed',
    );
    return json({
      job_id: startedJob.job_id,
      status: 'storage_failed',
      error: 'A stored application file reference could not be verified. No database records were deleted.',
    }, 202);
  }

  const bucket = env.APPLICATION_MEDIA;
  if (!bucket?.get || !bucket.delete || !bucket.list) {
    await recordApplicationErasureFailure(
      auth.supabase,
      startedJob.job_id,
      'storage_cleanup_failed',
      'storage_failed',
    );
    return json({
      job_id: startedJob.job_id,
      status: 'storage_failed',
      error: 'Private R2 storage is unavailable. The application and database records remain pending cleanup.',
    }, 202);
  }

  let listedKeys: string[];
  try {
    listedKeys = await listApplicationErasureObjects(bucket, startedJob.application_id);
  } catch (error) {
    await recordApplicationErasureFailure(
      auth.supabase,
      startedJob.job_id,
      'storage_listing_failed',
      'storage_failed',
    );
    console.error('Unable to inventory application R2 objects.', {
      operation: 'admin.applications.delete.storage_listing',
      error_code: error instanceof Error ? error.name : 'storage_listing_failed',
    });
    return json({
      job_id: startedJob.job_id,
      status: 'storage_failed',
      error: 'Application-owned files could not be completely inventoried. No database rows were deleted; retry deletion to resume.',
    }, 202);
  }

  const requestedKeys = [...new Set([
    ...startedJob.object_keys,
    ...listedKeys,
    `official-documents/${startedJob.application_id}.pdf`,
  ])].sort();
  const { data: recorded, error: recordError } = await auth.supabase.rpc(
    'record_application_erasure_objects',
    { p_job_id: startedJob.job_id, p_object_keys: requestedKeys },
  );
  if (recordError) {
    await recordApplicationErasureFailure(
      auth.supabase,
      startedJob.job_id,
      'object_key_unverified',
      'storage_failed',
    );
    return json({
      job_id: startedJob.job_id,
      status: 'storage_failed',
      error: 'Application-owned storage references could not be safely recorded. No files or database rows were deleted.',
    }, 202);
  }

  const recordedJob = Array.isArray(recorded) ? recorded[0] as ApplicationErasureJob | undefined : undefined;
  if (!recordedJob ||
    recordedJob.job_id !== startedJob.job_id ||
    recordedJob.application_id !== startedJob.application_id ||
    !Array.isArray(recordedJob.object_keys) ||
    recordedJob.object_keys.some((key) => typeof key !== 'string' ||
      !isApplicationErasureObjectKey(startedJob.application_id, key))) {
    await recordApplicationErasureFailure(
      auth.supabase,
      startedJob.job_id,
      'object_key_unverified',
      'storage_failed',
    );
    return json({
      job_id: startedJob.job_id,
      status: 'storage_failed',
      error: 'The saved storage inventory could not be verified. No database rows were deleted.',
    }, 202);
  }

  const verifiedKeys = [...new Set(recordedJob.object_keys)].sort();
  try {
    await deleteApplicationErasureObjects(bucket, startedJob.application_id, verifiedKeys);
  } catch (error) {
    await recordApplicationErasureFailure(
      auth.supabase,
      startedJob.job_id,
      'storage_cleanup_failed',
      'storage_failed',
    );
    console.error('Unable to verify application R2 object deletion.', {
      operation: 'admin.applications.delete.storage_cleanup',
      error_code: error instanceof Error ? error.name : 'storage_cleanup_failed',
    });
    return json({
      job_id: startedJob.job_id,
      status: 'storage_failed',
      error: 'Some application-owned files remain or could not be verified. Retry deletion to resume cleanup; database records remain intact.',
    }, 202);
  }

  const { data: completed, error: completeError } = await auth.supabase.rpc(
    'complete_application_erasure',
    {
      p_job_id: startedJob.job_id,
      p_verified_object_keys: verifiedKeys,
      p_actor_id: auth.profile.id,
    },
  );
  if (completeError) {
    if (completeError.message.includes('application_erasure_admin_required')) {
      return errorResponse('Only active Admins and Super Admins can permanently delete applications.', 403);
    }
    await recordApplicationErasureFailure(
      auth.supabase,
      startedJob.job_id,
      'database_finalize_failed',
      'database_failed',
    );
    console.error('Application storage cleanup completed but database erasure did not.', {
      operation: 'admin.applications.delete.database_finalize',
      error_code: completeError.code || 'database_query_failed',
    });
    return json({
      job_id: startedJob.job_id,
      status: 'database_failed',
      error: 'Storage cleanup is verified, but the database transaction failed and was rolled back. Retry deletion to finish.',
    }, 202);
  }

  const completedJob = Array.isArray(completed) ? completed[0] as {
    job_id?: string;
    status?: string;
    deleted_counts?: Record<string, number>;
    remaining_counts?: Record<string, number>;
  } | undefined : undefined;
  if (
    completedJob?.job_id !== startedJob.job_id ||
    completedJob.status !== 'completed' ||
    completedJob.deleted_counts?.applications !== 1 ||
    !Object.keys(completedJob.remaining_counts || {}).length ||
    Object.values(completedJob.remaining_counts || {}).some((count) => count !== 0)
  ) {
    await recordApplicationErasureFailure(
      auth.supabase,
      startedJob.job_id,
      'database_finalize_failed',
      'database_failed',
    );
    return json({
      job_id: startedJob.job_id,
      status: 'database_failed',
      error: 'The database did not confirm completion. Retry deletion to verify and finish cleanup.',
    }, 202);
  }
  return json({
    job_id: startedJob.job_id,
    status: 'completed',
    deleted_counts: completedJob.deleted_counts,
    remaining_counts: completedJob.remaining_counts,
  });
};

const getApplicationErasureJob = async (
  request: Request,
  env: Env,
  jobId: string,
): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'admin');
  if (isResponse(auth)) return auth;
  const { data, error } = await auth.supabase.rpc(
    'get_application_erasure_job',
    { p_job_id: jobId },
  );
  if (error) return errorResponse('Unable to load application cleanup status.', 500);
  const job = Array.isArray(data) ? data[0] : null;
  if (!job) return errorResponse('Application cleanup job not found.', 404);
  return json(job);
};

const updateApplicationStatus = async (request: Request, env: Env, id: string): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'staff');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  if (body.status !== 'Pending') {
    return errorResponse('Applications can only be returned to Pending here; use the approval action to accept an application.', 400);
  }

  const { data, error } = await auth.supabase.from('applications')
    .update({
      status: 'Pending',
      approved_by_user_id: null,
      approved_by_name: null,
      approved_at: null,
    })
    .eq('id', id)
    .select(READ_COLUMNS.applications)
    .maybeSingle();
  if (error) return errorResponse(`Unable to update application status: ${error.message}`, 500);
  return data ? json(data) : errorResponse('Application record not found.', 404);
};

const updateApplicationJoiningInformation = async (
  request: Request,
  env: Env,
  id: string,
): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'staff');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  if (!isValidJoiningInformationDraft(body.joining_information)) {
    return errorResponse('Joining information contains an invalid date, schedule, timing, placeholder, or venue.', 400);
  }
  const joiningInformation: JoiningInformationSettings = {
    joiningDate: body.joining_information.joiningDate.trim(),
    classSchedule: body.joining_information.classSchedule.trim(),
    classTimings: body.joining_information.classTimings.trim(),
    venue: body.joining_information.venue.trim(),
  };
  const { data, error } = await auth.supabase
    .from('applications')
    .update({ joining_information: joiningInformation })
    .eq('id', id)
    .eq('status', 'Pending')
    .select(READ_COLUMNS.applications)
    .maybeSingle();
  if (error) {
    console.error('Unable to save application joining information.', {
      operation: 'applications.joining_information.update',
      error_code: error.code || 'database_query_failed',
    });
    return errorResponse('Unable to save joining information.', 500);
  }
  if (!data) return errorResponse('Only a pending, active application can have joining information updated.', 409);
  return json(data);
};

const updateRequestStatus = async (
  request: Request,
  env: Env,
  table: 'callback_requests',
  id: string,
  allowedStatuses: readonly string[],
): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'staff');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  if (typeof body.status !== 'string' || !allowedStatuses.includes(body.status)) {
    return errorResponse(`status must be one of: ${allowedStatuses.join(', ')}.`, 400);
  }

  const { data, error } = await auth.supabase.from(table)
    .update({ status: body.status })
    .eq('id', id)
    .select('*')
    .maybeSingle();
  if (error) return errorResponse(`Unable to update request status: ${error.message}`, 500);
  return data ? json(data) : errorResponse('Request record not found.', 404);
};

const DEMO_CLASS_STATUSES = ['Pending', 'Contacted', 'Scheduled', 'Completed', 'Cancelled'] as const;
const MAX_DEMO_CLASS_INTERNAL_NOTES_LENGTH = 5000;
const MAX_CALLBACK_INTERNAL_NOTES_LENGTH = 5000;

const updateDemoClassRequestStatus = async (
  request: Request,
  env: Env,
  id: string,
): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'staff');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  if (typeof body.status !== 'string' || !DEMO_CLASS_STATUSES.includes(body.status as typeof DEMO_CLASS_STATUSES[number])) {
    return errorResponse(`status must be one of: ${DEMO_CLASS_STATUSES.join(', ')}.`, 400);
  }

  const { data, error } = await auth.supabase
    .from('demo_class_requests')
    .update({ status: body.status, updated_by_user_id: auth.profile.id })
    .eq('id', id)
    .select('id,full_name,mobile,email,program_name,qualification_category,parent_name,school_or_college_name,college_name,profession,educational_qualification,date_of_birth,address,city,additional_information,status,internal_notes,created_at')
    .maybeSingle();
  if (error) return errorResponse(`Unable to update demo request status: ${error.message}`, 500);
  return data ? json(data) : errorResponse('Demo class request not found.', 404);
};

const updateDemoClassRequestNotes = async (
  request: Request,
  env: Env,
  id: string,
): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'staff');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;

  if (typeof body.internal_notes !== 'string') {
    return errorResponse('internal_notes must be a string.', 400);
  }
  if (body.internal_notes.length > MAX_DEMO_CLASS_INTERNAL_NOTES_LENGTH) {
    return errorResponse(`internal_notes must be ${MAX_DEMO_CLASS_INTERNAL_NOTES_LENGTH} characters or fewer.`, 400);
  }

  const internalNotes = body.internal_notes.trim() ? body.internal_notes : null;
  const { data, error } = await auth.supabase
    .from('demo_class_requests')
    .update({ internal_notes: internalNotes })
    .eq('id', id)
    .select('id,internal_notes')
    .maybeSingle();
  if (error) return errorResponse(`Unable to save demo request notes: ${error.message}`, 500);
  return data ? json(data) : errorResponse('Demo class request not found.', 404);
};

const updateCallbackRequestNotes = async (
  request: Request,
  env: Env,
  id: string,
): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'staff');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;

  if (typeof body.internal_notes !== 'string') {
    return errorResponse('internal_notes must be a string.', 400);
  }
  if (body.internal_notes.length > MAX_CALLBACK_INTERNAL_NOTES_LENGTH) {
    return errorResponse(`internal_notes must be ${MAX_CALLBACK_INTERNAL_NOTES_LENGTH} characters or fewer.`, 400);
  }

  const internalNotes = body.internal_notes.trim() ? body.internal_notes : null;
  const { data, error } = await auth.supabase
    .from('callback_requests')
    .update({ internal_notes: internalNotes })
    .eq('id', id)
    .select('id,internal_notes')
    .maybeSingle();
  if (error) return errorResponse(`Unable to save callback request notes: ${error.message}`, 500);
  return data ? json(data) : errorResponse('Callback request not found.', 404);
};

const getDemoClassRequestPhoto = async (
  request: Request,
  env: Env,
  id: string,
): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'staff');
  if (isResponse(auth)) return auth;
  const { data, error } = await auth.supabase
    .from('demo_class_requests')
    .select('photo_object_key')
    .eq('id', id)
    .maybeSingle();
  if (error) return errorResponse(`Unable to load applicant photo record: ${error.message}`, 500);
  if (!data) return errorResponse('Demo class request not found.', 404);

  const key = data.photo_object_key;
  if (typeof key !== 'string' || !/^demo-class-requests\/[0-9a-f-]+\.(?:jpg|png|webp)$/i.test(key)) {
    return errorResponse('Applicant photo storage metadata is invalid.', 500);
  }
  const bucket = env.APPLICATION_MEDIA;
  if (!bucket?.get) return errorResponse('Private applicant photo storage is not configured.', 503);

  try {
    const object = await bucket.get(key);
    if (!object?.body) return errorResponse('Applicant photo was not found in private storage.', 404);
    const contentType = object.httpMetadata?.contentType;
    if (!contentType || !['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
      return errorResponse('Applicant photo has an unsupported stored content type.', 500);
    }
    return new Response(object.body, {
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (photoError) {
    console.error('Unable to retrieve private demo applicant photo.', {
      error: messageOf(photoError),
    });
    return errorResponse('Unable to retrieve applicant photo from private storage.', 502);
  }
};

const validateOfficialDocumentSettings = (
  value: unknown,
): OfficialDocumentSettings | Response => {
  const settings = mergeOfficialDocumentSettings(value);
  if (!settings || !isValidOfficialDocumentSettings(settings)) {
    return errorResponse('Document settings contain invalid fields.', 400);
  }
  const validatedTerms = validateOfficialTerms(settings.termsAndConditions);
  if (isResponse(validatedTerms)) return validatedTerms;
  settings.termsAndConditions = validatedTerms;
  const textFields: Array<[string, string, number]> = [
    ['academyName', settings.academyName, 200],
    ['address', settings.address, 1000],
    ['phone', settings.phone, 100],
    ['email', settings.email, 320],
    ['hours', settings.hours, 200],
    ['heading', settings.heading, 200],
    ['subtitle', settings.subtitle, 300],
    ['approvalMessage', settings.approvalMessage, 200],
    ['welcomeMessage', settings.welcomeMessage, 3000],
    ['footerText', settings.footerText, 300],
    ['motivationalTagline', settings.motivationalTagline, 300],
  ];
  for (const [field, text, limit] of textFields) {
    if (text.length > limit) return errorResponse(`${field} must be ${limit} characters or fewer.`, 400);
  }
  if (!settings.academyName.trim() || !settings.heading.trim() || !settings.approvalMessage.trim()) {
    return errorResponse('Academy name, heading, and approval message are required.', 400);
  }
  if (settings.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(settings.email)) {
    return errorResponse('Please enter a valid academy email address.', 400);
  }
  if ((settings.joiningInstructions || []).length > 30 ||
    (settings.joiningInstructions || []).some((instruction) => !instruction.trim() || instruction.length > 500)) {
    return errorResponse('Provide up to 30 non-empty joining instructions, each no longer than 500 characters.', 400);
  }
  if (Object.values(settings.sectionHeadings).some((heading) => !heading.trim() || heading.length > 100)) {
    return errorResponse('Section headings must be non-empty and no longer than 100 characters.', 400);
  }
  if (new Set(settings.layout.sectionOrder).size !== settings.layout.sectionOrder.length) {
    return errorResponse('Each PDF section must appear once in the section order.', 400);
  }
  if (settings.typography.titleSize < 12 || settings.typography.titleSize > 24 ||
    settings.typography.headingSize < 8 || settings.typography.headingSize > 16 ||
    settings.typography.bodySize < 7 || settings.typography.bodySize > 14 ||
    settings.layout.spacing < 0.75 || settings.layout.spacing > 1.75) {
    return errorResponse('Typography sizes or document spacing are outside supported limits.', 400);
  }
  const validAssetKey = (key: string | null) =>
    key === null || /^official-document-assets\/[0-9a-f-]+\.(?:jpg|png|webp)$/i.test(key);
  if (!validAssetKey(settings.logoObjectKey) || !validAssetKey(settings.graphicObjectKey)) {
    return errorResponse('Uploaded PDF asset references are invalid.', 400);
  }
  return settings;
};

const validateOfficialTerms = (value: unknown): OfficialTermAndCondition[] | Response => {
  if (!Array.isArray(value)) return errorResponse('Terms and conditions must be provided as a list.', 400);
  const terms: OfficialTermAndCondition[] = [];
  const ids = new Set<string>();
  const orders = new Set<number>();
  for (const [index, rawTerm] of value.entries()) {
    if (!rawTerm || typeof rawTerm !== 'object' || Array.isArray(rawTerm)) {
      return errorResponse(`Term ${index + 1} must be an object.`, 400);
    }
    const term = rawTerm as Record<string, unknown>;
    if (typeof term.id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(term.id) || ids.has(term.id)) {
      return errorResponse(`Term ${index + 1} must have a unique valid identifier.`, 400);
    }
    if (typeof term.title !== 'string' || typeof term.description !== 'string' ||
      !term.description.trim() || !Number.isInteger(term.displayOrder) ||
      (term.displayOrder as number) < 0 || typeof term.isActive !== 'boolean') {
      return errorResponse(`Term ${index + 1} must have a valid title, non-empty description, display order, and active status.`, 400);
    }
    if (orders.has(term.displayOrder as number)) {
      return errorResponse('Each term must have a unique display order.', 400);
    }
    const normalizeText = (text: string) => text
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
    const title = normalizeText(term.title);
    const description = normalizeText(term.description);
    if (!description.trim()) {
      return errorResponse(`Term ${index + 1} description is empty after sanitization.`, 400);
    }
    terms.push({
      id: term.id,
      title,
      description,
      displayOrder: term.displayOrder as number,
      isActive: term.isActive,
    });
    ids.add(term.id);
    orders.add(term.displayOrder as number);
  }
  return terms;
};

const getPublicOfficialDocumentTerms = async (
  env: Env,
): Promise<Response> => {
  const supabase = getSupabaseClient(env, false, 'public.official_document_terms.read');
  if (!supabase) return json({ termsAndConditions: [] });
  const { data, error } = await supabase
    .from('official_document_settings')
    .select('document_data, updated_at')
    .eq('setting_key', 'admission_approval')
    .maybeSingle();
  if (error) return errorResponse('Unable to load Terms & Conditions.', 503);
  const settings = mergeOfficialDocumentSettings(data?.document_data ?? DEFAULT_OFFICIAL_DOCUMENT_SETTINGS);
  if (!settings) return errorResponse('Saved official document settings are invalid.', 500);
  return json({
    termsAndConditions: settings.termsAndConditions
      .filter((term) => term.isActive)
      .sort((left, right) => left.displayOrder - right.displayOrder),
    updated_at: data?.updated_at ?? null,
  });
};

const getOfficialDocumentTerms = async (
  request: Request,
  env: Env,
): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;
  const { data, error } = await auth.supabase
    .from('official_document_settings')
    .select('document_data, updated_at')
    .eq('setting_key', 'admission_approval')
    .maybeSingle();
  if (error) return errorResponse('Unable to load saved Terms & Conditions.', 503);
  const settings = mergeOfficialDocumentSettings(data?.document_data ?? DEFAULT_OFFICIAL_DOCUMENT_SETTINGS);
  if (!settings) return errorResponse('Saved official document settings are invalid.', 500);
  return json({ termsAndConditions: settings.termsAndConditions, updated_at: data?.updated_at ?? null });
};

const saveOfficialDocumentTerms = async (
  request: Request,
  env: Env,
): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  const terms = validateOfficialTerms(body.termsAndConditions);
  if (isResponse(terms)) return terms;
  const { data, error } = await auth.supabase.rpc('update_official_document_settings', {
    p_settings: { termsAndConditions: terms },
    p_updated_by: auth.profile.id,
  });
  if (error) {
    console.error('Unable to persist official document terms.', {
      ...officialTermsRpcDiagnostic(error),
    });
    return errorResponse('Unable to save Terms & Conditions. Your saved version has not been changed.', 503);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return errorResponse('Terms & Conditions were not returned after saving.', 503);
  }
  const result = data as { settings?: unknown; updated_at?: unknown };
  const settings = mergeOfficialDocumentSettings(result.settings);
  if (!settings) return errorResponse('Saved official document settings are invalid.', 500);
  return json({
    termsAndConditions: settings.termsAndConditions,
    updated_at: typeof result.updated_at === 'string' ? result.updated_at : null,
  });
};

const getEmailSettings = async (request: Request, env: Env): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;
  const result = await readEmailSettings(auth.supabase);
  if (result.issue) {
    console.error('Email settings could not be loaded from Supabase.', {
      operation: 'admin.email_settings.read',
      error_code: result.issue,
    });
    return errorResponse('Email settings could not be loaded. Verify that the email settings migration is installed.', 503);
  }
  const { data: brandingData, error: brandingError } = await auth.supabase
    .from('site_branding')
    .select('logo_url')
    .limit(1)
    .maybeSingle();
  if (brandingError) {
    console.error('Email preview could not load the current academy logo.', {
      operation: 'admin.email_settings.logo_read',
      error_code: brandingError.code || 'database_query_failed',
    });
    return errorResponse('Email preview could not load the current academy logo.', 503);
  }
  return json({
    settings: result.settings,
    updated_at: result.updated_at,
    updated_by: result.updated_by,
    header_photo_url: resolvePublicEmailImageUrl(
      result.settings.branding.headerPhotoKey,
      env.CLOUDFLARE_R2_PUBLIC_URL,
    ),
    current_logo_url: resolvePublicEmailImageUrl(
      brandingData?.logo_url,
      env.CLOUDFLARE_R2_PUBLIC_URL,
    ),
  });
};

const isEmailHeaderPhotoKey = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^email-assets\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp)$/i.test(value);

const deleteUnusedEmailHeaderPhoto = async (
  env: Env,
  supabase: SupabaseClient,
  objectKey: string,
): Promise<boolean> => {
  const currentSettings = await readEmailSettings(supabase);
  if (currentSettings.issue) throw new Error('Email settings could not be checked before photo cleanup.');
  if (currentSettings.settings.branding.headerPhotoKey === objectKey) return false;
  await deleteFromR2(env, objectKey, 'email-assets');
  return true;
};

const uploadEmailHeaderPhoto = async (request: Request, env: Env): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  const image = decodeImage(body.image_file_base64, MAX_BRANDING_LOGO_HERO_IMAGE_BYTES);
  if (isResponse(image)) return image;

  const upload = await uploadToR2(env, image, 'email-assets');
  if (isResponse(upload)) return upload;
  const photoUrl = resolvePublicEmailImageUrl(upload.key, env.CLOUDFLARE_R2_PUBLIC_URL);
  if (!photoUrl) {
    try {
      await deleteFromR2(env, upload.key, 'email-assets');
    } catch (cleanupError) {
      console.error('Email header photo uploaded with an invalid public URL and could not be cleaned up.', {
        operation: 'admin.email_settings.photo_upload_cleanup',
        error: messageOf(cleanupError),
      });
    }
    return errorResponse('The configured R2 public URL is invalid for email photos.', 503);
  }
  return json({ object_key: upload.key, photo_url: photoUrl });
};

const deleteEmailHeaderPhoto = async (request: Request, env: Env): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;
  const objectKey = new URL(request.url).searchParams.get('key');
  if (!isEmailHeaderPhotoKey(objectKey)) return errorResponse('Invalid email header photo key.', 400);

  try {
    const deleted = await deleteUnusedEmailHeaderPhoto(env, auth.supabase, objectKey);
    if (!deleted) {
      return errorResponse('The saved email header photo cannot be deleted before its settings are changed.', 409);
    }
    return json({ success: true });
  } catch (error) {
    if (messageOf(error) === 'Email settings could not be checked before photo cleanup.') {
      return errorResponse(messageOf(error), 503);
    }
    console.error('Email header photo cleanup failed.', {
      operation: 'admin.email_settings.photo_delete',
      error: messageOf(error),
    });
    return errorResponse('The email header photo could not be removed from R2.', 502);
  }
};

const saveEmailSettings = async (request: Request, env: Env): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  const settings = normalizeEmailSettings(body.settings);
  if (!settings) return errorResponse('Email settings are invalid. Review the text, colors, email address, and HTTPS URLs.', 400);

  const previousSettings = await readEmailSettings(auth.supabase);
  if (previousSettings.issue) return errorResponse('Email settings could not be checked before saving.', 503);
  const previousPhotoKey = previousSettings.settings.branding.headerPhotoKey;
  const nextPhotoKey = settings.branding.headerPhotoKey;
  if (nextPhotoKey && nextPhotoKey !== previousPhotoKey) {
    const bucket = env.PUBLIC_MEDIA;
    if (!bucket?.get) return errorResponse('Public R2 photo storage is unavailable for email photo validation.', 503);
    try {
      const uploadedPhoto = await bucket.get(nextPhotoKey);
      if (!uploadedPhoto?.body ||
        !['image/jpeg', 'image/png', 'image/webp'].includes(uploadedPhoto.httpMetadata?.contentType || '')) {
        return errorResponse('The selected email header photo was not found or is not a supported image.', 400);
      }
      await uploadedPhoto.body.cancel();
    } catch (photoVerificationError) {
      console.error('Email header photo could not be verified in R2.', {
        operation: 'admin.email_settings.photo_verify',
        error: messageOf(photoVerificationError),
      });
      return errorResponse('The selected email header photo could not be verified in R2.', 502);
    }
  }

  const { data, error } = await auth.supabase
    .from('email_template_settings')
    .upsert({
      setting_key: 'default',
      settings,
      updated_at: new Date().toISOString(),
      updated_by: auth.profile.id,
    }, { onConflict: 'setting_key' })
    .select('settings,updated_at,updated_by')
    .single();
  if (error || !data) {
    console.error('Email settings could not be saved.', {
      operation: 'admin.email_settings.save',
      error_code: error?.code || 'database_write_failed',
    });
    return errorResponse('Email settings could not be saved. Check the database migration and try again.', 503);
  }
  const savedSettings = normalizeEmailSettings(data.settings);
  if (!savedSettings) return errorResponse('Saved email settings could not be validated.', 500);
  let photoCleanupWarning: string | undefined;
  if (previousPhotoKey && previousPhotoKey !== savedSettings.branding.headerPhotoKey) {
    try {
      await deleteUnusedEmailHeaderPhoto(env, auth.supabase, previousPhotoKey);
    } catch (cleanupError) {
      console.error('Replaced email header photo could not be cleaned up.', {
        operation: 'admin.email_settings.photo_replace_cleanup',
        error: messageOf(cleanupError),
      });
      photoCleanupWarning = 'Settings were saved, but the previous photo could not be removed from R2.';
    }
  }
  return json({
    settings: savedSettings,
    updated_at: data.updated_at,
    updated_by: data.updated_by,
    ...(photoCleanupWarning ? { photo_cleanup_warning: photoCleanupWarning } : {}),
  });
};

const resetEmailSettings = async (request: Request, env: Env): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;
  const previousSettings = await readEmailSettings(auth.supabase);
  if (previousSettings.issue) return errorResponse('Email settings could not be checked before restoring defaults.', 503);
  const { data, error } = await auth.supabase
    .from('email_template_settings')
    .upsert({
      setting_key: 'default',
      settings: DEFAULT_EMAIL_SETTINGS,
      updated_at: new Date().toISOString(),
      updated_by: auth.profile.id,
    }, { onConflict: 'setting_key' })
    .select('settings,updated_at,updated_by')
    .single();
  if (error || !data) {
    console.error('Default email settings could not be restored.', {
      operation: 'admin.email_settings.reset',
      error_code: error?.code || 'database_write_failed',
    });
    return errorResponse('Default email design could not be restored. Check the database migration and try again.', 503);
  }
  const settings = normalizeEmailSettings(data.settings);
  if (!settings) return errorResponse('Restored default email settings could not be validated.', 500);
  let photoCleanupWarning: string | undefined;
  const previousPhotoKey = previousSettings.settings.branding.headerPhotoKey;
  if (previousPhotoKey) {
    try {
      await deleteUnusedEmailHeaderPhoto(env, auth.supabase, previousPhotoKey);
    } catch (cleanupError) {
      console.error('Restored email defaults but could not clean up the previous header photo.', {
        operation: 'admin.email_settings.photo_reset_cleanup',
        error: messageOf(cleanupError),
      });
      photoCleanupWarning = 'Default settings were restored, but the previous photo could not be removed from R2.';
    }
  }
  return json({
    settings,
    updated_at: data.updated_at,
    updated_by: data.updated_by,
    ...(photoCleanupWarning ? { photo_cleanup_warning: photoCleanupWarning } : {}),
  });
};

const getOfficialDocumentSettings = async (
  request: Request,
  env: Env,
): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;

  const { data, error } = await auth.supabase
    .from('official_document_settings')
    .select('document_data, updated_at, updated_by')
    .eq('setting_key', 'admission_approval')
    .maybeSingle();

  if (error) {
    return errorResponse(
      `Unable to load official document settings: ${error.message}`,
      500,
    );
  }

  const settings = mergeOfficialDocumentSettings(data?.document_data ?? DEFAULT_OFFICIAL_DOCUMENT_SETTINGS);
  if (!settings) return errorResponse('Saved official document settings are invalid.', 500);
  return json({
    settings: { ...settings, logoObjectKey: null, graphicObjectKey: null },
    has_logo: Boolean(settings.logoObjectKey),
    has_graphic: Boolean(settings.graphicObjectKey),
    updated_at: data?.updated_at ?? null,
    updated_by: data?.updated_by ?? null,
  });
};

const saveOfficialDocumentSettings = async (
  request: Request,
  env: Env,
): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;

  const body = await parseJson(request);
  if (isResponse(body)) return body;

  if (!body.settings || typeof body.settings !== 'object' || Array.isArray(body.settings)) {
    return errorResponse('Document settings must be a JSON object.', 400);
  }
  if ((body.remove_logo !== undefined && typeof body.remove_logo !== 'boolean') ||
    (body.remove_graphic !== undefined && typeof body.remove_graphic !== 'boolean')) {
    return errorResponse('Official document asset removal flags must be boolean.', 400);
  }
  const { data: currentData, error: currentError } = await auth.supabase
    .from('official_document_settings')
    .select('document_data')
    .eq('setting_key', 'admission_approval')
    .maybeSingle();
  if (currentError) return errorResponse('Unable to load current official document settings.', 500);
  const currentSettings = mergeOfficialDocumentSettings(currentData?.document_data ?? DEFAULT_OFFICIAL_DOCUMENT_SETTINGS);
  if (!currentSettings) return errorResponse('Saved official document settings are invalid.', 500);
  const supplied = body.settings as Record<string, unknown>;
  const candidate = {
    ...currentSettings,
    ...supplied,
    logoObjectKey: body.remove_logo === true ? null : currentSettings.logoObjectKey,
    graphicObjectKey: body.remove_graphic === true ? null : currentSettings.graphicObjectKey,
    sectionHeadings: {
      ...currentSettings.sectionHeadings,
      ...(supplied.sectionHeadings && typeof supplied.sectionHeadings === 'object' ? supplied.sectionHeadings : {}),
    },
    colors: {
      ...currentSettings.colors,
      ...(supplied.colors && typeof supplied.colors === 'object' ? supplied.colors : {}),
    },
    typography: {
      ...currentSettings.typography,
      ...(supplied.typography && typeof supplied.typography === 'object' ? supplied.typography : {}),
    },
    layout: {
      ...currentSettings.layout,
      ...(supplied.layout && typeof supplied.layout === 'object' ? supplied.layout : {}),
    },
  };

  const uploadedAssets: Array<{ key: string; field: 'logoObjectKey' | 'graphicObjectKey' }> = [];
  for (const [field, settingField] of [
    ['logo_file_base64', 'logoObjectKey'],
    ['graphic_file_base64', 'graphicObjectKey'],
  ] as const) {
    if (body[field] === undefined) continue;
    const image = decodeImage(body[field], MAX_BRANDING_LOGO_HERO_IMAGE_BYTES);
    if (isResponse(image)) return image;
    if (image.mime !== 'image/png' && image.mime !== 'image/jpeg') {
      return errorResponse('Official PDF logos and graphics must be JPEG or PNG images.', 400);
    }
    const upload = await uploadToR2(env, image, 'official-document-assets');
    if (isResponse(upload)) {
      for (const asset of uploadedAssets) {
        try { await deleteFromR2(env, asset.key, 'official-document-assets'); } catch (cleanupError) {
          console.error('Unable to clean up an unused official document image.', { error: messageOf(cleanupError) });
        }
      }
      return upload;
    }
    uploadedAssets.push({ key: upload.key, field: settingField });
    candidate[settingField] = upload.key;
  }

  const validated = validateOfficialDocumentSettings(candidate);
  if (isResponse(validated)) {
    for (const asset of uploadedAssets) {
      try { await deleteFromR2(env, asset.key, 'official-document-assets'); } catch (cleanupError) {
        console.error('Unable to clean up an invalid official document image.', { error: messageOf(cleanupError) });
      }
    }
    return validated;
  }

  const settingsToPersist = { ...validated, termsAndConditions: undefined };
  const { data, error } = await auth.supabase.rpc('update_official_document_settings', {
    p_settings: settingsToPersist,
    p_updated_by: auth.profile.id,
  });

  if (error) {
    for (const asset of uploadedAssets) {
      try { await deleteFromR2(env, asset.key, 'official-document-assets'); } catch (cleanupError) {
        console.error('Unable to clean up an unsaved official document image.', { error: messageOf(cleanupError) });
      }
    }
    return errorResponse(
      `Unable to save official document settings: ${error.message}`,
      500,
    );
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return errorResponse('Official document settings were not returned after saving.', 503);
  }
  const saved = data as { settings?: unknown; updated_at?: unknown };
  const savedSettings = mergeOfficialDocumentSettings(saved.settings);
  if (!savedSettings) return errorResponse('Saved official document settings are invalid.', 500);
  return json({
    settings: { ...savedSettings, logoObjectKey: null, graphicObjectKey: null },
    has_logo: Boolean(savedSettings.logoObjectKey),
    has_graphic: Boolean(savedSettings.graphicObjectKey),
    updated_at: typeof saved.updated_at === 'string' ? saved.updated_at : null,
    updated_by: auth.profile.id,
  });
};

const responseWithPdf = (bytes: Uint8Array, filename: string, disposition: 'inline' | 'attachment'): Response => {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return new Response(buffer, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${disposition}; filename="${filename}"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
};

const previewOfficialDocument = async (
  request: Request,
  env: Env,
): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  const { data: saved, error: settingsError } = await auth.supabase
    .from('official_document_settings')
    .select('document_data')
    .eq('setting_key', 'admission_approval')
    .maybeSingle();
  if (settingsError) return errorResponse('Unable to load official document settings.', 503);
  const baseSettings = mergeOfficialDocumentSettings(saved?.document_data ?? DEFAULT_OFFICIAL_DOCUMENT_SETTINGS);
  if (!baseSettings) return errorResponse('Saved official document settings are invalid.', 503);
  const settings = body.settings === undefined
    ? baseSettings
    : validateOfficialDocumentSettings({
      ...baseSettings,
      ...(body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings)
        ? body.settings as Record<string, unknown>
        : {}),
      sectionHeadings: {
        ...baseSettings.sectionHeadings,
        ...((body.settings as Record<string, unknown> | undefined)?.sectionHeadings as Record<string, unknown> || {}),
      },
      colors: {
        ...baseSettings.colors,
        ...((body.settings as Record<string, unknown> | undefined)?.colors as Record<string, unknown> || {}),
      },
      typography: {
        ...baseSettings.typography,
        ...((body.settings as Record<string, unknown> | undefined)?.typography as Record<string, unknown> || {}),
      },
      layout: {
        ...baseSettings.layout,
        ...((body.settings as Record<string, unknown> | undefined)?.layout as Record<string, unknown> || {}),
      },
    });
  if (isResponse(settings)) return settings;

  const assets: Parameters<typeof generateOfficialPdf>[0]['assets'] = {};
  const watermark = await loadPdfWatermark(env);
  if (isResponse(watermark)) return watermark;
  if (watermark) assets.watermark = watermark;
  if (settings.layout.showLogo) {
    const headerLogo = await loadCurrentBrandingLogo(env);
    if (headerLogo) assets.headerLogo = headerLogo;
  }
  if (settings.layout.showDecorations) {
    if (body.graphic_file_base64 !== undefined) {
      const graphic = decodeImage(body.graphic_file_base64, MAX_BRANDING_LOGO_HERO_IMAGE_BYTES);
      if (isResponse(graphic)) return graphic;
      if (graphic.mime !== 'image/png' && graphic.mime !== 'image/jpeg') {
        return errorResponse('Official PDF graphics must be JPEG or PNG images.', 400);
      }
      assets.graphic = { bytes: graphic.bytes, mime: graphic.mime };
    } else if (settings.graphicObjectKey) {
      const graphic = await readPrivateR2Object(env, settings.graphicObjectKey, 'official-document-assets');
      if (isResponse(graphic)) return graphic;
      if (graphic.mime !== 'image/png' && graphic.mime !== 'image/jpeg') {
        return errorResponse('The configured PDF decorative graphic must be JPEG or PNG.', 422);
      }
      assets.graphic = { bytes: graphic.bytes, mime: graphic.mime };
    }
  }
  let bytes: Uint8Array;
  try {
    const pdfInput: Parameters<typeof generateOfficialPdf>[0] = {
      settings,
      student: {
        fullName: 'Preview Student',
        studentId: 'PREVIEW-ONLY',
        applicationNumber: 'PREVIEW-ONLY',
        qualificationCategory: 'Graduate',
        qualification: 'Synthetic preview data',
        programName: 'Preview course',
        email: 'preview@example.invalid',
        mobile: '0000000000',
        dateOfBirth: '2000-01-01',
        address: 'Synthetic preview address',
      },
      course: {
        name: 'Preview course',
        duration: 'Preview data only',
        mode: 'Preview only',
        level: 'Sample',
      },
      joiningInformation: {
        joiningDate: 'Preview only',
        classSchedule: 'Preview only',
        classTimings: 'Preview only',
        venue: 'Preview only',
      },
      assets,
      previewOnly: true,
    };
    if (containsKannadaText({
      settings: pdfInput.settings,
      student: pdfInput.student,
      course: pdfInput.course,
      joiningInformation: pdfInput.joiningInformation,
    })) {
      pdfInput.assets = {
        ...assets,
        kannadaFonts: await loadKannadaFonts(env),
      };
    }
    bytes = await generateOfficialPdf(pdfInput);
  } catch (error) {
    console.error('Official PDF preview generation failed.', { error: messageOf(error) });
    return errorResponse('The official PDF preview could not be generated.', 503);
  }
  return responseWithPdf(bytes, 'Official_Document_PREVIEW.pdf', body.download === true ? 'attachment' : 'inline');
};

const getOfficialDocumentVersions = async (
  request: Request,
  env: Env,
): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;
  const url = new URL(request.url);
  const applicationId = url.searchParams.get('application_id') || '';
  const applicationReference = url.searchParams.get('application_reference') || '';
  if ((!validId(applicationId) && !/^UEA-APP-[0-9]{4}-[0-9]+$/.test(applicationReference)) ||
    (applicationId && applicationReference)) {
    return errorResponse('A valid application_id or application_reference is required.', 400);
  }
  const issuanceType = url.searchParams.get('issuance_type') || 'approval';
  if (issuanceType !== 'approval' && issuanceType !== 'payment_update') {
    return errorResponse('issuance_type must be approval or payment_update.', 400);
  }
  let query = auth.supabase
    .from('official_document_issuances')
    .select('version_number,issuance_type,status,email_status,generated_at,created_at,snapshot')
    .eq('issuance_type', issuanceType)
    .order('version_number', { ascending: false });
  query = validId(applicationId)
    ? query.eq('application_id', applicationId)
    : query.eq('application_reference', applicationReference);
  const { data, error } = await query;
  if (error) return errorResponse('Unable to load official document version history.', 500);
  const versions = (data || []).map((issuance: Record<string, any>) => ({
    version_number: issuance.version_number,
    issuance_type: issuance.issuance_type,
    status: issuance.status,
    email_status: issuance.email_status,
    generated_at: issuance.generated_at,
    created_at: issuance.created_at,
  }));
  return json(versions);
};

const getIssuedOfficialDocument = async (
  request: Request,
  env: Env,
): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;
  const url = new URL(request.url);
  const applicationId = url.searchParams.get('application_id') || '';
  const applicationReference = url.searchParams.get('application_reference') || '';
  if ((!validId(applicationId) && !/^UEA-APP-[0-9]{4}-[0-9]+$/.test(applicationReference)) ||
    (applicationId && applicationReference)) {
    return errorResponse('A valid application_id or application_reference is required.', 400);
  }
  const issuanceType = url.searchParams.get('issuance_type') || 'approval';
  if (issuanceType !== 'approval' && issuanceType !== 'payment_update') {
    return errorResponse('issuance_type must be approval or payment_update.', 400);
  }
  const requestedVersion = url.searchParams.get('version');
  if (requestedVersion !== null && (!/^\d+$/.test(requestedVersion) || Number(requestedVersion) < 1)) {
    return errorResponse('version must be a positive integer.', 400);
  }
  let issuanceQuery = auth.supabase
    .from('official_document_issuances')
    .select('id,application_id,application_reference,version_number,issuance_type,snapshot,pdf_object_key,status')
    .eq('issuance_type', issuanceType);
  issuanceQuery = validId(applicationId)
    ? issuanceQuery.eq('application_id', applicationId)
    : issuanceQuery.eq('application_reference', applicationReference);
  if (requestedVersion !== null) {
    issuanceQuery = issuanceQuery.eq('version_number', Number(requestedVersion));
  } else {
    issuanceQuery = issuanceQuery.eq('status', 'ready').order('version_number', { ascending: false }).limit(1);
  }
  const { data: issuance, error } = await issuanceQuery.maybeSingle();
  if (error) return errorResponse('Unable to load the issued official document.', 500);
  if (!issuance) return errorResponse('No official document has been issued for this application.', 404);
  if (issuance.status !== 'ready') return errorResponse('This document version is not ready for download.', 409);
  const documentApplicationId = typeof issuance.application_id === 'string'
    ? issuance.application_id
    : typeof issuance.snapshot?.application?.id === 'string'
      ? issuance.snapshot.application.id
      : '';
  if (!validId(documentApplicationId)) {
    return errorResponse('The saved document is missing its original application identifier.', 409);
  }
  const bytes = await ensureIssuedOfficialPdf(
    auth.supabase,
    env,
    issuance,
    issuance.snapshot,
    documentApplicationId,
  );
  if (isResponse(bytes)) return bytes;
  return responseWithPdf(
    bytes,
    `Issued_V${issuance.version_number}_${issuance.application_reference.replace(/[^A-Za-z0-9_-]/g, '_')}.pdf`,
    'attachment',
  );
};

const getOfficialDocumentAsset = async (
  request: Request,
  env: Env,
): Promise<Response> => {
  const assetType = new URL(request.url).searchParams.get('type');
  if (assetType !== 'logo' && assetType !== 'graphic') return errorResponse('Asset type must be logo or graphic.', 400);
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;
  const settings = await loadOfficialDocumentSettings(auth.supabase);
  if (isResponse(settings)) return settings;
  const key = assetType === 'logo' ? settings.logoObjectKey : settings.graphicObjectKey;
  if (!key) return errorResponse('This PDF image has not been configured.', 404);
  const asset = await readPrivateR2Object(env, key, 'official-document-assets');
  if (isResponse(asset)) return asset;
  const buffer = new ArrayBuffer(asset.bytes.byteLength);
  new Uint8Array(buffer).set(asset.bytes);
  return new Response(buffer, {
    headers: {
      'Content-Type': asset.mime,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
};

const updateBranding = async (request: Request, env: Env): Promise<Response> => {
  const auth = await requireAdmin(request, env, 'super_admin');
  if (isResponse(auth)) return auth;
  const body = await parseJson(request);
  if (isResponse(body)) return body;
  const normalizedBody = { ...body };
  if (body.main_logo_alt !== undefined) normalizedBody.logo_alt = body.main_logo_alt;
  if (body.primary_color !== undefined) normalizedBody.primary_orange = body.primary_color;
  if (body.secondary_color !== undefined) normalizedBody.primary_green = body.secondary_color;
  const columns = [
    'academy_name', 'tagline', 'logo_url', 'logo_alt', 'favicon_url',
    'footer_logo_url', 'hero_photo_url', 'primary_orange', 'primary_green',
  ] as const;
  const imageColumns = ['logo_url', 'favicon_url', 'footer_logo_url', 'hero_photo_url'] as const;
  const updates: Record<string, unknown> = {};
  const uploadedImages: Array<{ column: (typeof imageColumns)[number]; key: string; url: string }> = [];
  const imageFields = [
    { field: 'logo_file_base64', column: 'logo_url' },
    { field: 'favicon_file_base64', column: 'favicon_url' },
    { field: 'footer_logo_file_base64', column: 'footer_logo_url' },
    { field: 'hero_photo_file_base64', column: 'hero_photo_url' },
  ] as const;
  const cleanupUploadedImages = async () => {
    for (const image of uploadedImages) {
      try {
        await deleteFromR2(env, image.key, 'branding');
      } catch (error) {
        console.error('[branding_upload_cleanup_failed]', {
          key: image.key,
          error: messageOf(error),
        });
      }
    }
  };

  for (const { field, column } of imageFields) {
    if (body[field] === undefined) continue;
    const image = decodeImage(
      body[field],
      MAX_BRANDING_LOGO_HERO_IMAGE_BYTES,
    );
    if (isResponse(image)) {
      await cleanupUploadedImages();
      return image;
    }
    const upload = await uploadToR2(env, image, 'branding');
    if (isResponse(upload)) {
      await cleanupUploadedImages();
      return upload;
    }
    uploadedImages.push({ column, key: upload.key, url: upload.url });
    updates[column] = upload.url;
  }

  for (const column of columns) {
    if (uploadedImages.some((image) => image.column === column)) continue;
    if (normalizedBody[column] === undefined) continue;
    if (['academy_name', 'tagline', 'logo_alt'].includes(column)) {
      const value = optionalString(normalizedBody[column], column, 500);
      if (isResponse(value)) {
        await cleanupUploadedImages();
        return value;
      }
      updates[column] = value;
    } else {
      const value = optionalString(normalizedBody[column], column, 2048);
      if (isResponse(value)) {
        await cleanupUploadedImages();
        return value;
      }
      if (
        (column === 'primary_orange' || column === 'primary_green') &&
        value !== null &&
        !/^#[0-9a-f]{6}$/i.test(value)
      ) {
        await cleanupUploadedImages();
        return errorResponse(`${column} must be a six-digit hexadecimal color.`, 400);
      }
      updates[column] = value;
    }
  }
  if (!Object.keys(updates).length) {
    await cleanupUploadedImages();
    return errorResponse('At least one branding field is required.', 400);
  }
  if (updates.academy_name === null) updates.academy_name = "Uptrend's English Academy";
  if (updates.tagline === null) updates.tagline = 'Professional Spoken English & Communication Skills';
  if (updates.logo_alt === null) updates.logo_alt = "Uptrend's English Academy Davangere Logo";
  if (updates.favicon_url === null) updates.favicon_url = '/favicon.ico';
  if (updates.primary_orange === null) updates.primary_orange = '#ea580c';
  if (updates.primary_green === null) updates.primary_green = '#16a34a';
  updates.updated_at = new Date().toISOString();

  const { data: existing, error: readError } = await auth.supabase
    .from('site_branding')
    .select('id,logo_url,favicon_url,footer_logo_url,hero_photo_url')
    .limit(1)
    .maybeSingle();
  if (readError) {
    await cleanupUploadedImages();
    return errorResponse(`Unable to load site branding: ${readError.message}`, 500);
  }
  const result = existing?.id
    ? await auth.supabase.from('site_branding').update(updates).eq('id', existing.id).select().single()
    : await auth.supabase.from('site_branding').insert({
      id: crypto.randomUUID(),
      academy_name: "Uptrend's English Academy",
      tagline: 'Professional Spoken English & Communication Skills',
      logo_alt: "Uptrend's English Academy Davangere Logo",
      favicon_url: '/favicon.ico',
      primary_orange: '#ea580c',
      primary_green: '#16a34a',
      ...updates,
    }).select().single();
  if (result.error) {
    await cleanupUploadedImages();
    return errorResponse(`Failed to update site branding: ${result.error.message}`, 500);
  }

  for (const column of imageColumns) {
    if (updates[column] === undefined) continue;
    if (existing?.[column] === result.data?.[column]) continue;
    const previousKey = objectKeyFromMetadata(env, existing?.[column], 'branding');
    const replacementKey = uploadedImages.find((image) => image.column === column)?.key;
    if (!previousKey || previousKey === replacementKey) continue;
    try {
      await deleteFromR2(env, previousKey, 'branding');
    } catch (error) {
      console.error('[branding_old_asset_cleanup_failed]', {
        key: previousKey,
        error: messageOf(error),
      });
    }
  }

  return json(result.data);
};

const methodNotAllowed = (methods: string[]) => json({ error: 'Method not allowed for this API route.' }, 405, { Allow: methods.join(', ') });

export async function handleApiRequest(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  const method = request.method.toUpperCase();

  try {
    const origin = request.headers.get('origin');
    if (origin) {
      let requestOrigin: string;
      try {
        requestOrigin = new URL(origin).origin;
      } catch {
        return errorResponse('Invalid Origin header.', 400);
      }
      if (requestOrigin !== new URL(request.url).origin) {
        return errorResponse('Cross-origin API requests are not allowed.', 403);
      }
    }

    if (pathname === '/api/site-favicon') {
      if (method === 'GET') return getSiteFavicon(env);
      return methodNotAllowed(['GET']);
    }

    if (pathname === '/api/system-status' && method === 'GET') {
      logBindingPresence(env);
      const [supabaseHealth, resendHealth, r2Health] = await Promise.all([
        checkSupabaseHealth(env),
        checkResendHealth(env),
        checkR2Health(env),
      ]);
      return json({
        supabase: supabaseHealth,
        resend: resendHealth,
        r2_storage: r2Health,
        server_time: new Date().toISOString(),
      });
    }

    if (pathname === '/api/programs' && method === 'GET') {
      const supabase = getSupabaseClient(env, false, 'public.programs.read');
      return supabase ? readTable(supabase, 'programs', READ_COLUMNS.programs, { publishedColumn: 'is_published', orderColumn: 'display_order' }) : errorResponse('Supabase is not configured.', 503);
    }
    if (pathname === '/api/announcements' && method === 'GET') {
      const supabase = getSupabaseClient(env, false, 'public.announcements.read');
      return supabase ? readTable(supabase, 'announcements', READ_COLUMNS.announcements, { publishedColumn: 'is_active', orderColumn: 'display_order' }) : errorResponse('Supabase is not configured.', 503);
    }
    if (pathname === '/api/terms-and-conditions' && method === 'GET') {
      return getPublicOfficialDocumentTerms(env);
    }
    if (pathname === '/api/media' && method === 'GET') {
      const supabase = getSupabaseClient(env, false, 'public.media.read');
      return supabase ? readTable(supabase, 'media_items', READ_COLUMNS.media, { publishedColumn: 'is_published', orderColumn: 'display_order' }) : errorResponse('Supabase is not configured.', 503);
    }
    if (pathname === '/api/faqs' && method === 'GET') {
      const supabase = getSupabaseClient(env, false, 'public.faqs.read');
      return supabase ? readTable(supabase, 'faqs', READ_COLUMNS.faqs, { publishedColumn: 'is_published', orderColumn: 'display_order' }) : errorResponse('Supabase is not configured.', 503);
    }
    if (pathname === '/api/branding' && method === 'GET') {
      const supabase = getSupabaseClient(env, false, 'public.branding.read');
      if (!supabase) return errorResponse('Supabase is not configured.', 503);
      const { data, error } = await supabase.from('site_branding').select('id,academy_name,tagline,logo_url,logo_alt,favicon_url,footer_logo_url,hero_photo_url,primary_orange,primary_green,updated_at').limit(1).maybeSingle();
      if (error) return errorResponse(`Unable to read branding: ${error.message}`, 500);
      return json(data || {});
    }
    if (pathname === '/api/about-us/assets') {
      if (method !== 'GET') return methodNotAllowed(['GET']);
      const objectKey = new URL(request.url).searchParams.get('key');
      if (!isAboutUsObjectKey(objectKey)) return errorResponse('Invalid About Us image key.', 400);
      return readAboutUsAsset(env, objectKey, true);
    }
    if (pathname === '/api/admin/about-us/assets') {
      if (method === 'POST') return uploadAboutUsAsset(request, env);
      if (method === 'GET' || method === 'DELETE') {
        const auth = await requireAdmin(request, env, 'super_admin');
        if (isResponse(auth)) return auth;
        const objectKey = new URL(request.url).searchParams.get('key');
        if (!isAboutUsObjectKey(objectKey)) return errorResponse('Invalid About Us image key.', 400);
        if (method === 'GET') return readAboutUsAsset(env, objectKey, false);
        return deleteAboutUsAsset(env, auth.supabase, objectKey);
      }
      return methodNotAllowed(['GET', 'POST', 'DELETE']);
    }

    if (pathname === '/api/apply' && method === 'POST') return submitApplication(request, env);
    if (pathname === '/api/demo-class-requests' && method === 'POST') return submitDemoClassRequest(request, env);
    if (pathname === '/api/callback-request' && method === 'POST') return submitCallback(request, env);
    if (pathname === '/api/approve-application' && method === 'POST') return approveApplication(request, env);
    const officialPdfResendRoute = pathname.match(
      /^\/api\/admin\/applications\/([^/]+)\/resend-official-pdf$/,
    );
    if (officialPdfResendRoute) {
      if (method === 'POST') return resendOfficialApprovalPdf(request, env, officialPdfResendRoute[1]);
      return methodNotAllowed(['POST']);
    }

    if (pathname === '/api/admin/programs') {
      if (method === 'GET') return adminTable(request, env, 'programs', READ_COLUMNS.programs, 'display_order', true, 'admin');
      if (method === 'POST') return createProgram(request, env);
      return methodNotAllowed(['GET', 'POST']);
    }
    if (pathname === '/api/admin/announcements') {
      if (method === 'GET') return adminTable(request, env, 'announcements', READ_COLUMNS.announcements, 'display_order', true, 'admin');
      if (method === 'POST') return createAnnouncement(request, env);
      return methodNotAllowed(['GET', 'POST']);
    }
    if (pathname === '/api/admin/faqs') {
      if (method === 'GET') return adminTable(request, env, 'faqs', READ_COLUMNS.faqs, 'display_order', true, 'admin');
      if (method === 'POST') return createFaq(request, env);
      return methodNotAllowed(['GET', 'POST']);
    }
    if (pathname === '/api/admin/reviews') {
      if (method === 'GET') return adminTable(request, env, 'reviews', READ_COLUMNS.reviews, 'created_at', false, 'staff');
      if (method === 'POST') return createReview(request, env);
      return methodNotAllowed(['GET', 'POST']);
    }
    if (pathname === '/api/admin/media') {
      if (method === 'GET') return adminTable(request, env, 'media_items', READ_COLUMNS.media, 'display_order', true, 'admin');
      if (method === 'POST') return createMedia(request, env);
      return methodNotAllowed(['GET', 'POST']);
    }
    if (pathname.startsWith('/api/admin/team-members/')) {
      const id = pathname.slice('/api/admin/team-members/'.length);
      if (!id || id.includes('/')) return errorResponse('Invalid instructor ID.', 400);
      let instructorId: string;
      try { instructorId = decodeURIComponent(id); } catch { return errorResponse('Invalid instructor ID.', 400); }
      if (!validId(instructorId)) return errorResponse('Instructor ID must be a valid UUID.', 400);
      if (method === 'DELETE') return deleteTeamMember(request, env, instructorId);
      return methodNotAllowed(['DELETE']);
    }
    const applicationErasureJobRoute = pathname.match(
      /^\/api\/admin\/application-erasure-jobs\/([^/]+)$/,
    );
    if (applicationErasureJobRoute) {
      let jobId: string;
      try { jobId = decodeURIComponent(applicationErasureJobRoute[1]); } catch {
        return errorResponse('Invalid application cleanup job ID.', 400);
      }
      if (!validId(jobId)) return errorResponse('Application cleanup job ID must be a valid UUID.', 400);
      if (method === 'GET') return getApplicationErasureJob(request, env, jobId);
      return methodNotAllowed(['GET']);
    }

    const demoPhotoRoute = pathname.match(/^\/api\/admin\/demo-class-requests\/([^/]+)\/photo$/);
    if (demoPhotoRoute) {
      let requestId: string;
      try { requestId = decodeURIComponent(demoPhotoRoute[1]); } catch {
        return errorResponse('Invalid demo class request ID.', 400);
      }
      if (!validId(requestId)) return errorResponse('Demo class request ID must be a valid UUID.', 400);
      if (method === 'GET') return getDemoClassRequestPhoto(request, env, requestId);
      return methodNotAllowed(['GET']);
    }

    const demoNotesRoute = pathname.match(/^\/api\/admin\/demo-class-requests\/([^/]+)\/notes$/);
    if (demoNotesRoute) {
      let requestId: string;
      try { requestId = decodeURIComponent(demoNotesRoute[1]); } catch {
        return errorResponse('Invalid demo class request ID.', 400);
      }
      if (!validId(requestId)) return errorResponse('Demo class request ID must be a valid UUID.', 400);
      if (method === 'PUT') return updateDemoClassRequestNotes(request, env, requestId);
      return methodNotAllowed(['PUT']);
    }

    const callbackNotesRoute = pathname.match(/^\/api\/admin\/callbacks\/([^/]+)\/notes$/);
    if (callbackNotesRoute) {
      let requestId: string;
      try { requestId = decodeURIComponent(callbackNotesRoute[1]); } catch {
        return errorResponse('Invalid callback request ID.', 400);
      }
      if (!validId(requestId)) return errorResponse('Callback request ID must be a valid UUID.', 400);
      if (method === 'PUT') return updateCallbackRequestNotes(request, env, requestId);
      return methodNotAllowed(['PUT']);
    }

    const applicationJoiningInformationRoute = pathname.match(
      /^\/api\/admin\/applications\/([^/]+)\/joining-information$/,
    );
    if (applicationJoiningInformationRoute) {
      let applicationId: string;
      try { applicationId = decodeURIComponent(applicationJoiningInformationRoute[1]); } catch {
        return errorResponse('Invalid application ID.', 400);
      }
      if (!validId(applicationId)) return errorResponse('Application ID must be a valid UUID.', 400);
      if (method === 'PUT') {
        return updateApplicationJoiningInformation(request, env, applicationId);
      }
      return methodNotAllowed(['PUT']);
    }

    const profileRecoveryRoute = pathname.match(/^\/api\/admin\/profiles\/([^/]+)\/password-recovery$/);
    if (profileRecoveryRoute) {
      if (method !== 'POST') return methodNotAllowed(['POST']);
      let profileId: string;
      try { profileId = decodeURIComponent(profileRecoveryRoute[1]); } catch {
        return errorResponse('Invalid profile ID.', 400);
      }
      if (!validId(profileId)) return errorResponse('Profile ID must be a valid UUID.', 400);
      return sendProfilePasswordRecovery(request, env, profileId);
    }

    const idRoute = pathname.match(/^\/api\/admin\/(programs|announcements|reviews|faqs|media|applications|demo-class-requests|callbacks|profiles)\/([^/]+)$/);
    if (idRoute) {
      let id: string;
      try { id = decodeURIComponent(idRoute[2]); } catch { return errorResponse('Invalid resource ID.', 400); }
      if (!validId(id)) return errorResponse('Resource ID must be a valid UUID.', 400);
      const resource = idRoute[1];
      if (resource === 'programs') {
        if (method === 'PUT') return updateProgram(request, env, id);
        if (method === 'DELETE') return deleteRow(request, env, 'programs', id, 'admin', 'Program');
        return methodNotAllowed(['PUT', 'DELETE']);
      }
      if (resource === 'announcements') {
        if (method === 'PUT') return updateAnnouncement(request, env, id);
        if (method === 'DELETE') return deleteRow(request, env, 'announcements', id, 'admin', 'Announcement');
        return methodNotAllowed(['PUT', 'DELETE']);
      }
      if (resource === 'faqs') {
        if (method === 'PUT') return updateFaq(request, env, id);
        if (method === 'DELETE') return deleteRow(request, env, 'faqs', id, 'admin', 'FAQ');
        return methodNotAllowed(['PUT', 'DELETE']);
      }
      if (resource === 'reviews') {
        if (method === 'PUT') return updateReview(request, env, id);
        if (method === 'DELETE') return deleteRow(request, env, 'reviews', id, 'staff', 'Review');
        return methodNotAllowed(['PUT', 'DELETE']);
      }
      if (resource === 'media') {
        if (method === 'PUT') return updateMedia(request, env, id);
        if (method === 'DELETE') return deleteMedia(request, env, id);
        return methodNotAllowed(['PUT', 'DELETE']);
      }
      if (resource === 'applications') {
        if (method === 'PUT') return updateApplicationStatus(request, env, id);
        if (method === 'DELETE') return deleteApplication(request, env, id);
        return methodNotAllowed(['PUT', 'DELETE']);
      }
      if (resource === 'demo-class-requests') {
        if (method === 'PUT') return updateDemoClassRequestStatus(request, env, id);
        if (method === 'DELETE') return deleteRow(request, env, 'demo_class_requests', id, 'admin', 'Demo class request');
        return methodNotAllowed(['PUT', 'DELETE']);
      }
      if (resource === 'callbacks') {
        if (method === 'PUT') return updateRequestStatus(request, env, 'callback_requests', id, ['Pending', 'Contacted', 'Completed']);
        if (method === 'DELETE') return deleteRow(request, env, 'callback_requests', id, 'staff', 'Callback request');
        return methodNotAllowed(['PUT', 'DELETE']);
      }
      if (resource === 'profiles' && method === 'PUT') return updateProfile(request, env, id);
      return methodNotAllowed(resource === 'profiles' ? ['PUT'] : ['PUT', 'DELETE']);
    }

    if (pathname === '/api/admin/applications' && method === 'GET') return getAdminApplications(request, env);
    if (pathname === '/api/admin/demo-class-requests' && method === 'GET') return adminTable(request, env, 'demo_class_requests', READ_COLUMNS.demoClassRequests, 'created_at');
    if (pathname === '/api/admin/notifications' && method === 'GET') return adminTable(request, env, 'application_notifications', READ_COLUMNS.notifications, 'created_at', false, 'super_admin');
    if (pathname === '/api/admin/callbacks' && method === 'GET') return adminTable(request, env, 'callback_requests', READ_COLUMNS.callbacks, 'created_at');
    if (pathname === '/api/admin/profiles' && method === 'GET') return adminTable(request, env, 'admin_profiles', READ_COLUMNS.profiles, 'created_at', true, 'super_admin');
    if (pathname === '/api/admin/branding' && method === 'PUT') return updateBranding(request, env);
    if (pathname === '/api/admin/email-settings' && method === 'GET') return getEmailSettings(request, env);
    if (pathname === '/api/admin/email-settings' && method === 'PUT') return saveEmailSettings(request, env);
    if (pathname === '/api/admin/email-settings/reset' && method === 'POST') return resetEmailSettings(request, env);
    if (pathname === '/api/admin/email-settings/header-photo') {
      if (method === 'POST') return uploadEmailHeaderPhoto(request, env);
      if (method === 'DELETE') return deleteEmailHeaderPhoto(request, env);
      return methodNotAllowed(['POST', 'DELETE']);
    }
    if (pathname === '/api/admin/official-document/terms') {
      if (method === 'GET') return getOfficialDocumentTerms(request, env);
      if (method === 'PUT') return saveOfficialDocumentTerms(request, env);
      return methodNotAllowed(['GET', 'PUT']);
    }
    if (pathname === '/api/admin/official-document' && method === 'GET') {
      return getOfficialDocumentSettings(request, env);
    }
    if (pathname === '/api/admin/official-document' && method === 'PUT') {
      return saveOfficialDocumentSettings(request, env);
    }
    if (pathname === '/api/admin/official-document/preview') {
      if (method === 'POST') return previewOfficialDocument(request, env);
      return methodNotAllowed(['POST']);
    }
    if (pathname === '/api/admin/official-document/versions') {
      if (method === 'GET') return getOfficialDocumentVersions(request, env);
      return methodNotAllowed(['GET']);
    }
    if (pathname === '/api/admin/official-document/issued') {
      if (method === 'GET') return getIssuedOfficialDocument(request, env);
      return methodNotAllowed(['GET']);
    }
    if (pathname === '/api/admin/official-document/assets') {
      if (method === 'GET') return getOfficialDocumentAsset(request, env);
      return methodNotAllowed(['GET']);
    }

    if (pathname.startsWith('/api/')) {
      const allowedMethods: Record<string, string[]> = {
        '/api/system-status': ['GET'],
        '/api/programs': ['GET'],
        '/api/announcements': ['GET'],
        '/api/terms-and-conditions': ['GET'],
        '/api/media': ['GET'],
        '/api/faqs': ['GET'],
        '/api/branding': ['GET'],
        '/api/about-us/assets': ['GET'],
        '/api/admin/about-us/assets': ['GET', 'POST', 'DELETE'],
        '/api/apply': ['POST'],
        '/api/demo-class-requests': ['POST'],
        '/api/callback-request': ['POST'],
        '/api/approve-application': ['POST'],
        '/api/admin/applications': ['GET'],
        '/api/admin/demo-class-requests': ['GET'],
        '/api/admin/notifications': ['GET'],
        '/api/admin/callbacks': ['GET'],
        '/api/admin/profiles': ['GET'],
        '/api/admin/branding': ['PUT'],
        '/api/admin/email-settings': ['GET', 'PUT'],
        '/api/admin/email-settings/reset': ['POST'],
        '/api/admin/email-settings/header-photo': ['POST', 'DELETE'],
        '/api/admin/official-document': ['GET', 'PUT'],
        '/api/admin/official-document/terms': ['GET', 'PUT'],
        '/api/admin/programs': ['GET', 'POST'],
        '/api/admin/announcements': ['GET', 'POST'],
        '/api/admin/faqs': ['GET', 'POST'],
        '/api/admin/reviews': ['GET', 'POST'],
        '/api/admin/media': ['GET', 'POST'],
      };
      const allowed = allowedMethods[pathname];
      if (allowed) return methodNotAllowed(allowed);
      return errorResponse('API route not found.', 404);
    }
    return errorResponse('Not an API request.', 404);
  } catch (error) {
    const resource = pathname.match(/^\/api\/admin\/(programs|announcements|reviews|faqs|media|applications|demo-class-requests|callbacks|profiles)(?:\/|$)/)?.[1];
    const operation = pathname === '/api/system-status'
      ? 'system_status'
      : pathname.startsWith('/api/admin/')
        ? `admin.${resource || 'request'}`
        : pathname.startsWith('/api/')
          ? `public.${pathname.slice('/api/'.length).split('/')[0] || 'request'}`
          : 'api.request';
    logApiDiagnostic(operation, 'unhandled_exception');
    return errorResponse('The API request could not be completed.', 500);
  }
}
