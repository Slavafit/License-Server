import dashboardHtml from "../license-dashboard.html";

export interface Env {
  DB: D1Database;
  ADMIN_KEY: string;
  ADMIN_ORIGIN?: string;
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_CLIENT_EMAIL?: string;
  FIREBASE_PRIVATE_KEY?: string;
}

type JsonObject = Record<string, unknown>;
type LicenseInput = { email: string; device_id: string; app_id: string; app_name: string };

type LicenseRow = {
  id: number; token: string; app_id: string; device_id: string;
  is_active: number; is_trial: number; expires_at: number | null;
  warehouse_id: string | null; country_code: string | null;
  recovery_allowed_until: number | null;
};

function country(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (value !== "ES" && value !== "US") throw new ClientError("country_code must be ES or US");
  return value;
}

function warehouse(value: unknown, suppliedCountry?: unknown): { warehouse_id: string | null; country_code: string | null } {
  if (value === null || value === "" || value === undefined) return { warehouse_id: null, country_code: null };
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value)) throw new ClientError("Invalid warehouse_id");
  const inferred = value.startsWith("es-") ? "ES" : value.startsWith("us-") ? "US" : null;
  const requested = country(suppliedCountry);
  if (inferred && requested && inferred !== requested) throw new ClientError("country_code conflicts with warehouse_id");
  return { warehouse_id: value, country_code: inferred ?? requested };
}

function firebaseConfigured(env: Env): boolean {
  return Boolean(env.FIREBASE_PROJECT_ID?.trim() && env.FIREBASE_CLIENT_EMAIL?.trim() && env.FIREBASE_PRIVATE_KEY?.trim());
}

function base64url(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, b => String.fromCharCode(b)).join("")).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function licenseResponse(env: Env, row: LicenseRow, data: JsonObject, status = 200): Promise<Response> {
  if (!row.warehouse_id) return json(data, status);
  const claims = {
    warehouse_id: row.warehouse_id, country_code: row.country_code,
    license_active: true, license_expires_at: row.expires_at ?? 0,
    license_id: row.id, app_id: row.app_id,
  };
  const result: JsonObject = { ...data, warehouse_id: row.warehouse_id, country_code: row.country_code };
  if (!firebaseConfigured(env)) {
    console.error("firebase_auth_unconfigured");
  } else {
    try {
      const issuedAt = now();
      const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
      const payload = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
        iss: env.FIREBASE_CLIENT_EMAIL, sub: env.FIREBASE_CLIENT_EMAIL,
        aud: "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit",
        iat: issuedAt, exp: issuedAt + 3600, uid: `license:${row.id}`, claims,
      })}`;
      const pem = env.FIREBASE_PRIVATE_KEY!.replace(/\\n/g, "\n")
        .replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
      const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), c => c.charCodeAt(0)),
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
      const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(payload));
      result.firebase_token = `${payload}.${base64url(new Uint8Array(signature))}`;
    } catch {
      // Never log key material, tokens, or errors that may contain private inputs.
      console.error("firebase_auth_signing_failed");
    }
  }
  return json(result, status);
}

const TRIAL_DAYS = 3;
const DAY_SECONDS = 86_400;
const MAX_BODY_BYTES = 8_192;
const MAX_ACTIVATIONS_PER_DAY = 5;
const SECURITY_HEADERS: HeadersInit = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

class ClientError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

function now(): number { return Math.floor(Date.now() / 1000); }

function json(data: unknown, status = 200, extra?: HeadersInit): Response {
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("Content-Type", "application/json; charset=utf-8");
  if (extra) new Headers(extra).forEach((value, key) => headers.set(key, value));
  return new Response(JSON.stringify(data), { status, headers });
}

function withHeaders(response: Response, extra: HeadersInit): Response {
  const headers = new Headers(response.headers);
  new Headers(extra).forEach((value, key) => headers.set(key, value));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function err(message: string, status = 400, code?: string): Response {
  return json({ ok: false, error: message, ...(code ? { code } : {}) }, status);
}

function methodNotAllowed(allowed: string): Response {
  return json({ ok: false, error: "Method not allowed", code: "method_not_allowed" }, 405, { Allow: allowed });
}

function generateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

async function digest(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
}

async function sha256(value: string): Promise<string> {
  return Array.from(new Uint8Array(await digest(value)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function secureEqual(left: string, right: string): Promise<boolean> {
  const [leftHash, rightHash] = await Promise.all([digest(left), digest(right)]);
  return crypto.subtle.timingSafeEqual(leftHash, rightHash);
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown, name: string, max: number): string {
  if (typeof value !== "string") throw new ClientError(`${name} must be a string`);
  const result = value.trim();
  if (!result || result.length > max) throw new ClientError(`${name} must be between 1 and ${max} characters`);
  return result;
}

function parseLicense(body: unknown): LicenseInput {
  if (!isObject(body)) throw new ClientError("JSON object required");
  const email = cleanString(body.email, "email", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ClientError("email is invalid");
  return {
    email,
    device_id: cleanString(body.device_id, "device_id", 200),
    app_id: cleanString(body.app_id, "app_id", 100),
    app_name: typeof body.app_name === "string" ? body.app_name.trim().slice(0, 100) : "",
  };
}

function positiveInteger(value: unknown, name: string, max: number): number | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new ClientError(`${name} must be an integer between 1 and ${max}`);
  }
  return value;
}

async function readJson(request: Request): Promise<unknown> {
  if (!(request.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/json")) {
    throw new ClientError("Content-Type must be application/json", 415);
  }
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new ClientError("Request body is too large", 413);
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) throw new ClientError("Request body is too large", 413);
  try { return JSON.parse(text) as unknown; } catch { throw new ClientError("Invalid JSON"); }
}

function corsHeaders(request: Request, env: Env): HeadersInit | undefined {
  const origin = request.headers.get("Origin");
  if (!origin || !env.ADMIN_ORIGIN || origin !== env.ADMIN_ORIGIN) return undefined;
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

function clientIp(request: Request): string { return request.headers.get("CF-Connecting-IP") ?? "unknown"; }

async function isAdmin(request: Request, env: Env): Promise<boolean> {
  const provided = request.headers.get("X-Admin-Key") ?? "";
  return Boolean(provided && env.ADMIN_KEY && await secureEqual(provided, env.ADMIN_KEY));
}

async function limitActivation(request: Request, env: Env, appId: string): Promise<void> {
  const bucket = Math.floor(now() / DAY_SECONDS);
  const keyHash = await sha256(`${clientIp(request)}:${appId}`);
  await env.DB.prepare(
    `INSERT INTO activation_limits (key_hash, bucket, attempts) VALUES (?, ?, 1)
     ON CONFLICT(key_hash, bucket) DO UPDATE SET attempts = attempts + 1`,
  ).bind(keyHash, bucket).run();
  const row = await env.DB.prepare("SELECT attempts FROM activation_limits WHERE key_hash = ? AND bucket = ?")
    .bind(keyHash, bucket).first<{ attempts: number }>();
  if ((row?.attempts ?? 0) > MAX_ACTIVATIONS_PER_DAY) throw new ClientError("Too many activation attempts", 429);
}

async function audit(request: Request, env: Env, action: string, licenseId: number | null, details: JsonObject = {}): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO admin_audit (action, license_id, actor, ip_hash, details, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(
    action,
    licenseId,
    request.headers.get("Cf-Access-Authenticated-User-Email") ?? "admin-key",
    await sha256(clientIp(request)),
    JSON.stringify(details),
    now(),
  ).run();
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const cors = corsHeaders(request, env);
    if (method === "OPTIONS") return cors ? new Response(null, { status: 204, headers: cors }) : err("Origin not allowed", 403);
    try {
      let response: Response;
      if (url.pathname === "/activate") response = method === "POST" ? await activate(request, env) : methodNotAllowed("POST");
      else if (url.pathname === "/verify") response = method === "POST" ? await verify(request, env) : methodNotAllowed("POST");
      else if (url.pathname === "/health" && method === "GET") response = json({ ok: true, firebase_auth_configured: firebaseConfigured(env) });
      else if ((url.pathname === "/admin" || url.pathname === "/admin/") && method === "GET") response = dashboard();
      else if (url.pathname.startsWith("/admin/")) {
        response = await isAdmin(request, env)
          ? await routeAdmin(request, env, url.pathname, method)
          : json({ ok: false, error: "Unauthorized", code: "unauthorized" }, 401, { "WWW-Authenticate": "AdminKey" });
      } else response = err("Not found", 404, "not_found");
      return cors ? withHeaders(response, cors) : response;
    } catch (error) {
      if (error instanceof ClientError) return err(error.message, error.status);
      console.error(JSON.stringify({ message: "request_failed", method, path: url.pathname, error: error instanceof Error ? error.message : String(error) }));
      return err("Internal server error", 500, "internal_error");
    }
  },
} satisfies ExportedHandler<Env>;

function dashboard(): Response {
  return new Response(dashboardHtml, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; font-src https://cdn.jsdelivr.net; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
    },
  });
}

async function routeAdmin(request: Request, env: Env, path: string, method: string): Promise<Response> {
  if (path === "/admin/firestore/migrate-warehouse") return method === "POST" ? adminMigrateWarehouse(request, env) : methodNotAllowed("POST");
  if (path === "/admin/firestore/migrate-order-contents") return method === "POST" ? adminMigrateOrderContents(request, env) : methodNotAllowed("POST");
  if (path === "/admin/license-recovery") return method === "POST" ? adminLicenseRecovery(request, env) : methodNotAllowed("POST");
  if (path === "/admin/archive") return method === "POST" ? adminArchive(request, env) : methodNotAllowed("POST");
  if (path === "/admin/warehouse") return method === "POST" ? adminWarehouse(request, env) : methodNotAllowed("POST");
  if (path === "/admin/create") return method === "POST" ? adminCreate(request, env) : methodNotAllowed("POST");
  if (path === "/admin/revoke") return method === "POST" ? adminSetActive(request, env, false) : methodNotAllowed("POST");
  if (path === "/admin/restore") return method === "POST" ? adminSetActive(request, env, true) : methodNotAllowed("POST");
  if (path === "/admin/licenses") return method === "GET" ? adminList(request, env) : methodNotAllowed("GET");
  if (path === "/admin/apps") return method === "GET" ? adminApps(env) : methodNotAllowed("GET");
  if (path === "/admin/audit") return method === "GET" ? adminAudit(env) : methodNotAllowed("GET");
  return err("Not found", 404, "not_found");
}

type FirestoreDocument = { name?: string; fields?: Record<string, unknown> };
type FirestoreCollection = typeof FIRESTORE_WAREHOUSE_COLLECTIONS[number];
type FirestoreMigrationResult = {
  source_count: number;
  target_count: number;
  copy_count: number;
  skipped_existing: number;
};
type FirestorePendingDocument = { document: FirestoreDocument & { fields: Record<string, unknown> }; id: string };

const FIRESTORE_WAREHOUSE_COLLECTIONS = [
  "shipments",
  "box_entries",
  "order_contents",
  "box_inventory_reports",
  "product_catalog",
] as const;
const FIRESTORE_WRITE_BATCH_SIZE = 400;
const FIRESTORE_NAME_QUERY_BATCH_SIZE = 30;

async function firebaseAccessToken(env: Env): Promise<string> {
  if (!firebaseConfigured(env)) throw new ClientError("Firebase Admin is not configured", 503);
  const issuedAt = now();
  const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
  const payload = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iss: env.FIREBASE_CLIENT_EMAIL,
    sub: env.FIREBASE_CLIENT_EMAIL,
    aud: "https://oauth2.googleapis.com/token",
    scope: "https://www.googleapis.com/auth/datastore",
    iat: issuedAt,
    exp: issuedAt + 3600,
  })}`;
  const pem = env.FIREBASE_PRIVATE_KEY!.replace(/\\n/g, "\n")
    .replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const key = await crypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(atob(pem), c => c.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(payload));
  const assertion = `${payload}.${base64url(new Uint8Array(signature))}`;
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const result = await response.json() as { access_token?: string };
  if (!response.ok || !result.access_token) throw new ClientError("Could not authorize Firebase Admin", 502);
  return result.access_token;
}

async function listFirestoreDocuments(env: Env, token: string, warehouseId: string, collection: FirestoreCollection): Promise<FirestoreDocument[]> {
  const project = encodeURIComponent(env.FIREBASE_PROJECT_ID!.trim());
  const warehouseIdEncoded = encodeURIComponent(warehouseId);
  const base = `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/warehouses/${warehouseIdEncoded}/${collection}`;
  const documents: FirestoreDocument[] = [];
  let pageToken = "";
  do {
    const url = new URL(base);
    url.searchParams.set("pageSize", "300");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) throw new ClientError(`Could not read Firestore collection: ${collection}`, 502);
    const result = await response.json() as { documents?: FirestoreDocument[]; nextPageToken?: string };
    documents.push(...(result.documents ?? []));
    pageToken = result.nextPageToken ?? "";
  } while (pageToken);
  return documents;
}

export async function listMatchingFirestoreDocuments(
  env: Env,
  token: string,
  warehouseId: string,
  collection: FirestoreCollection,
  documentIds: string[],
  query: typeof fetch = fetch,
): Promise<FirestoreDocument[]> {
  if (!documentIds.length) return [];
  const projectId = env.FIREBASE_PROJECT_ID!.trim();
  const project = encodeURIComponent(projectId);
  const warehouseIdEncoded = encodeURIComponent(warehouseId);
  const queryUrl = `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/warehouses/${warehouseIdEncoded}:runQuery`;
  const batches: string[][] = [];
  for (let offset = 0; offset < documentIds.length; offset += FIRESTORE_NAME_QUERY_BATCH_SIZE) {
    batches.push(documentIds.slice(offset, offset + FIRESTORE_NAME_QUERY_BATCH_SIZE));
  }
  const responses = await Promise.all(batches.map(async ids => {
    const response = await query(queryUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: collection }],
          where: {
            fieldFilter: {
              field: { fieldPath: "__name__" },
              op: "IN",
              value: {
                arrayValue: {
                  values: ids.map(id => ({
                    referenceValue: `projects/${projectId}/databases/(default)/documents/warehouses/${warehouseId}/${collection}/${id}`,
                  })),
                },
              },
            },
          },
        },
      }),
    });
    if (!response.ok) throw new ClientError(`Could not check Firestore collection: ${collection}`, 502);
    const result = await response.json() as Array<{ document?: FirestoreDocument }>;
    return result.flatMap(item => item.document ? [item.document] : []);
  }));
  return responses.flat();
}

export async function countFirestoreDocuments(
  env: Env,
  token: string,
  warehouseId: string,
  collection: FirestoreCollection,
  aggregate: typeof fetch = fetch,
): Promise<number> {
  const project = encodeURIComponent(env.FIREBASE_PROJECT_ID!.trim());
  const warehouseIdEncoded = encodeURIComponent(warehouseId);
  const queryUrl = `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/warehouses/${warehouseIdEncoded}:runAggregationQuery`;
  const response = await aggregate(queryUrl, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      structuredAggregationQuery: {
        structuredQuery: { from: [{ collectionId: collection }] },
        aggregations: [{ alias: "total", count: {} }],
      },
    }),
  });
  if (!response.ok) throw new ClientError(`Could not count Firestore collection: ${collection}`, 502);
  const result = await response.json() as Array<{
    result?: { aggregateFields?: { total?: { integerValue?: string | number } } };
  }>;
  const value = result[0]?.result?.aggregateFields?.total?.integerValue;
  const count = typeof value === "number" ? value : Number.parseInt(value ?? "0", 10);
  if (!Number.isSafeInteger(count) || count < 0) throw new ClientError(`Invalid Firestore count: ${collection}`, 502);
  return count;
}

function firestoreDocumentId(document: FirestoreDocument): string | null {
  const id = document.name?.split("/").pop() ?? "";
  return id && !id.includes("/") ? id : null;
}

export function planFirestoreMigration(
  sourceDocuments: FirestoreDocument[],
  targetDocuments: FirestoreDocument[],
  targetCount = targetDocuments.length,
): { pending: FirestorePendingDocument[]; result: FirestoreMigrationResult } {
  const targetIds = new Set(targetDocuments.map(firestoreDocumentId).filter((id): id is string => Boolean(id)));
  const sourceWithIds = sourceDocuments
    .map(document => ({ document, id: firestoreDocumentId(document) }))
    .filter((item): item is FirestorePendingDocument => Boolean(item.id && item.document.fields));
  const pending = sourceWithIds.filter(({ id }) => !targetIds.has(id));
  return {
    pending,
    result: {
      source_count: sourceDocuments.length,
      target_count: targetCount,
      copy_count: pending.length,
      skipped_existing: sourceWithIds.length - pending.length,
    },
  };
}

export async function copyFirestoreDocuments(
  env: Env,
  token: string,
  target: string,
  collection: FirestoreCollection,
  pending: FirestorePendingDocument[],
  commit: typeof fetch = fetch,
): Promise<void> {
  const project = encodeURIComponent(env.FIREBASE_PROJECT_ID!.trim());
  const commitUrl = `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents:commit`;
  for (let offset = 0; offset < pending.length; offset += FIRESTORE_WRITE_BATCH_SIZE) {
    const writes = pending.slice(offset, offset + FIRESTORE_WRITE_BATCH_SIZE).map(({ document, id }) => ({
      update: {
        name: `projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/warehouses/${target}/${collection}/${id}`,
        fields: document.fields,
      },
      currentDocument: { exists: false },
    }));
    const response = await commit(commitUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ writes }),
    });
    if (!response.ok) throw new ClientError(`Could not copy Firestore collection: ${collection}`, 502);
  }
}

async function adminMigrateOrderContents(request: Request, env: Env): Promise<Response> {
  return migrateFirestoreWarehouse(request, env, ["order_contents"]);
}

async function adminMigrateWarehouse(request: Request, env: Env): Promise<Response> {
  return migrateFirestoreWarehouse(request, env, FIRESTORE_WAREHOUSE_COLLECTIONS);
}

async function migrateFirestoreWarehouse(
  request: Request,
  env: Env,
  collections: readonly FirestoreCollection[],
): Promise<Response> {
  const body = await readJson(request);
  if (!isObject(body)) throw new ClientError("JSON object required");
  const source = warehouse(body.source_warehouse).warehouse_id;
  const target = warehouse(body.target_warehouse).warehouse_id;
  if (!source || !target || source === target) throw new ClientError("Different source_warehouse and target_warehouse are required");
  const dryRun = body.dry_run !== false;
  const token = await firebaseAccessToken(env);
  const results: Partial<Record<FirestoreCollection, FirestoreMigrationResult>> = {};
  let copiedTotal = 0;
  for (const collection of collections) {
    const [sourceDocuments, targetCount] = await Promise.all([
      listFirestoreDocuments(env, token, source, collection),
      countFirestoreDocuments(env, token, target, collection),
    ]);
    const sourceIds = sourceDocuments.map(firestoreDocumentId).filter((id): id is string => Boolean(id));
    const targetDocuments = await listMatchingFirestoreDocuments(env, token, target, collection, sourceIds);
    const { pending, result } = planFirestoreMigration(sourceDocuments, targetDocuments, targetCount);

    if (!dryRun && pending.length) {
      await copyFirestoreDocuments(env, token, target, collection, pending);
    }

    copiedTotal += dryRun ? 0 : pending.length;
    results[collection] = result;
  }
  if (!dryRun && copiedTotal > 0) {
    await audit(request, env, "firestore.warehouse_migrated", null, {
      source_warehouse: source,
      target_warehouse: target,
      collections: results,
      copied: copiedTotal,
    });
  }
  const legacyResult = collections.length === 1 ? results[collections[0]] : undefined;
  return json({
    ok: true,
    dry_run: dryRun,
    source_warehouse: source,
    target_warehouse: target,
    collections: results,
    ...(legacyResult ?? {}),
  });
}

async function activate(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  const input = parseLicense(body);
  const suppliedToken = isObject(body) && typeof body.token === "string" ? body.token.trim() : "";
  await limitActivation(request, env, input.app_id);
  const existing = await env.DB.prepare(
    "SELECT * FROM licenses WHERE device_id = ? AND app_id = ? ORDER BY id DESC LIMIT 1",
  ).bind(input.device_id, input.app_id).first<LicenseRow>();

  if (existing) {
    if (!suppliedToken && existing.is_active &&
        (existing.expires_at === null || existing.expires_at > now()) &&
        existing.recovery_allowed_until != null && existing.recovery_allowed_until > now()) {
      const token = generateToken();
      // Compare-and-swap consumes the permission and rotates the token in one write.
      // Database time checks validity at the write, not only at the initial read.
      const recovered = await env.DB.prepare(
        `UPDATE licenses SET token = ?, recovery_allowed_until = NULL
         WHERE id = ? AND token = ? AND device_id = ? AND app_id = ?
           AND is_active = 1 AND (expires_at IS NULL OR expires_at > unixepoch())
           AND recovery_allowed_until > unixepoch()
         RETURNING *`,
      ).bind(token, existing.id, existing.token, input.device_id, input.app_id).first<LicenseRow>();
      if (recovered) {
        return licenseResponse(env, recovered, {
          ok: true, token, status: recovered.is_trial ? "trial" : "active", expires_at: recovered.expires_at,
        });
      }
      // A concurrent recovery, revocation or expiration must not reveal any token.
    }
    if (!suppliedToken || !(await secureEqual(suppliedToken, existing.token))) {
      return json({ ok: false, reason: "already_registered", message: "This device is already registered. Verify with the stored token or contact support." }, 409);
    }
    if (!existing.is_active) return json({ ok: false, reason: "revoked" }, 403);
    if (existing.expires_at !== null && existing.expires_at <= now()) {
      return json({ ok: false, reason: existing.is_trial ? "trial_expired" : "expired" }, 403);
    }
    return licenseResponse(env, existing, { ok: true, token: existing.token, status: existing.is_trial ? "trial" : "active", expires_at: existing.expires_at });
  }

  const requestedCountry = country(isObject(body) ? body.country_code : undefined);
  const token = generateToken();
  const expiresAt = now() + TRIAL_DAYS * DAY_SECONDS;
  const insert = env.DB.prepare(
    `INSERT INTO licenses (email, device_id, app_id, app_name, token, is_active, is_trial, expires_at, created_at)
     SELECT ?, ?, ?, ?, ?, 1, 1, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM licenses WHERE device_id = ? AND app_id = ?)`,
  ).bind(input.email, input.device_id, input.app_id, input.app_name, token, expiresAt, now(), input.device_id, input.app_id);
  await env.DB.batch([insert, env.DB.prepare(
    "UPDATE licenses SET warehouse_id = 'license-' || id, country_code = ? WHERE token = ? AND ? IS NOT NULL",
  ).bind(requestedCountry, token, requestedCountry)]);
  const created = await env.DB.prepare("SELECT * FROM licenses WHERE device_id = ? AND app_id = ? ORDER BY id DESC LIMIT 1")
    .bind(input.device_id, input.app_id).first<LicenseRow>();
  if (!created || created.token !== token) return json({ ok: false, reason: "already_registered" }, 409);
  return licenseResponse(env, created, { ok: true, token, status: "trial", expires_at: expiresAt }, 201);
}

async function verify(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!isObject(body)) throw new ClientError("JSON object required");
  const token = cleanString(body.token, "token", 128);
  const deviceId = cleanString(body.device_id, "device_id", 200);
  const appId = cleanString(body.app_id, "app_id", 100);
  const row = await env.DB.prepare(
    "SELECT * FROM licenses WHERE token = ? AND app_id = ? LIMIT 1",
  ).bind(token, appId).first<LicenseRow>();
  if (!row) return json({ ok: false, valid: false, reason: "not_found" });
  if (!row.is_active) return json({ ok: false, valid: false, reason: "revoked" });
  if (row.expires_at !== null && row.expires_at <= now()) return json({ ok: false, valid: false, reason: row.is_trial ? "trial_expired" : "expired" });
  if (!(await secureEqual(deviceId, row.device_id))) return json({ ok: false, valid: false, reason: "device_mismatch" });
  return licenseResponse(env, row, { ok: true, valid: true, status: row.is_trial ? "trial" : "active", expires_at: row.expires_at });
}

async function adminCreate(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  const input = parseLicense(body);
  if (!isObject(body)) throw new ClientError("JSON object required");
  const hasWarehouse = Object.hasOwn(body, "warehouse_id");
  const access = warehouse(body.warehouse_id, body.country_code);
  const days = positiveInteger(body.expires_days, "expires_days", 3650);
  const expiresAt = days === null ? null : now() + days * DAY_SECONDS;
  const existing = await env.DB.prepare("SELECT id FROM licenses WHERE device_id = ? AND app_id = ? ORDER BY id DESC LIMIT 1")
    .bind(input.device_id, input.app_id).first<{ id: number }>();
  if (existing) {
    await env.DB.prepare("UPDATE licenses SET is_active = 1, is_trial = 0, expires_at = ?, email = ?, app_name = ?, warehouse_id = CASE WHEN ? THEN ? ELSE warehouse_id END, country_code = CASE WHEN ? THEN ? ELSE country_code END WHERE id = ?")
      .bind(expiresAt, input.email, input.app_name, Number(hasWarehouse), access.warehouse_id, Number(hasWarehouse), access.country_code, existing.id).run();
    await audit(request, env, "license.activated", existing.id, { expires_at: expiresAt });
    return json({ ok: true, id: existing.id, action: "activated" });
  }
  const token = generateToken();
  const result = await env.DB.prepare(
    "INSERT INTO licenses (email, device_id, app_id, app_name, token, is_active, is_trial, expires_at, created_at, warehouse_id, country_code) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?)",
  ).bind(input.email, input.device_id, input.app_id, input.app_name, token, expiresAt, now(), access.warehouse_id, access.country_code).run();
  const id = Number(result.meta.last_row_id);
  await audit(request, env, "license.created", id, { app_id: input.app_id, expires_at: expiresAt });
  return json({ ok: true, id, token, action: "created" }, 201);
}

async function adminWarehouse(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!isObject(body) || typeof body.id !== "number" || !Number.isSafeInteger(body.id) || body.id < 1) throw new ClientError("A positive integer id is required");
  if (!Object.hasOwn(body, "warehouse_id")) throw new ClientError("warehouse_id is required");
  const access = warehouse(body.warehouse_id);
  const result = await env.DB.prepare("UPDATE licenses SET warehouse_id = ?, country_code = ? WHERE id = ?")
    .bind(access.warehouse_id, access.country_code, body.id).run();
  if (!result.meta.changes) return err("License not found", 404, "not_found");
  await audit(request, env, "license.warehouse", body.id, access);
  return json({ ok: true, id: body.id, ...access });
}

async function adminLicenseRecovery(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!isObject(body) || typeof body.id !== "number" || !Number.isSafeInteger(body.id) || body.id < 1) {
    throw new ClientError("A positive integer id is required");
  }
  const ttlMinutes = positiveInteger(body.ttl_minutes, "ttl_minutes", 10) ?? 10;
  const allowedUntil = now() + ttlMinutes * 60;
  const license = await env.DB.prepare(
    `UPDATE licenses SET recovery_allowed_until = ?
     WHERE id = ? AND is_active = 1 AND (expires_at IS NULL OR expires_at > unixepoch())
     RETURNING id, recovery_allowed_until`,
  ).bind(allowedUntil, body.id).first<{ id: number; recovery_allowed_until: number }>();
  if (!license) {
    const existing = await env.DB.prepare("SELECT id FROM licenses WHERE id = ?").bind(body.id).first();
    return existing ? err("License is revoked or expired", 409) : err("License not found", 404, "not_found");
  }
  await audit(request, env, "license.recovery_allowed", license.id, {
    ttl_minutes: ttlMinutes, recovery_allowed_until: license.recovery_allowed_until,
  });
  return json({ ok: true, ...license });
}

// Archive is dashboard metadata only: public activation and verification ignore it.
async function adminArchive(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!isObject(body) || typeof body.id !== "number" || !Number.isSafeInteger(body.id) || body.id < 1) {
    throw new ClientError("A positive integer id is required");
  }
  if (typeof body.archived !== "boolean") throw new ClientError("archived must be a boolean");
  const license = await env.DB.prepare("SELECT id FROM licenses WHERE id = ?").bind(body.id).first();
  if (!license) return err("License not found", 404, "not_found");
  if (body.archived) {
    await env.DB.prepare("INSERT INTO license_archive (license_id, archived_at) VALUES (?, ?) ON CONFLICT(license_id) DO NOTHING")
      .bind(body.id, now()).run();
  } else {
    await env.DB.prepare("DELETE FROM license_archive WHERE license_id = ?").bind(body.id).run();
  }
  await audit(request, env, body.archived ? "license.archived" : "license.unarchived", body.id);
  return json({ ok: true, id: body.id, archived: body.archived });
}

async function adminSetActive(request: Request, env: Env, active: boolean): Promise<Response> {
  const body = await readJson(request);
  if (!isObject(body) || typeof body.id !== "number" || !Number.isInteger(body.id) || body.id < 1) throw new ClientError("A positive integer id is required");
  const result = await env.DB.prepare("UPDATE licenses SET is_active = ? WHERE id = ?").bind(active ? 1 : 0, body.id).run();
  if (result.meta.changes === 0) return err("License not found", 404, "not_found");
  await audit(request, env, active ? "license.restored" : "license.revoked", body.id);
  return json({ ok: true, id: body.id });
}

async function adminList(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const appId = url.searchParams.get("app_id")?.trim().slice(0, 100) ?? "";
  const email = url.searchParams.get("email")?.trim().slice(0, 254) ?? "";
  const active = url.searchParams.get("active");
  const archived = url.searchParams.get("archived") ?? "0";
  if (!["0", "1", "all"].includes(archived)) throw new ClientError("archived must be 0, 1 or all");
  const requestedLimit = Number(url.searchParams.get("limit") ?? "100");
  const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 200) : 100;
  let query = `SELECT id, email, device_id, app_id, app_name, substr(token, -4) AS token_last4,
    is_active, is_trial, expires_at, created_at, warehouse_id, country_code, recovery_allowed_until,
    EXISTS (SELECT 1 FROM license_archive WHERE license_id = licenses.id) AS is_archived
    FROM licenses WHERE 1 = 1`;
  const params: Array<string | number> = [];
  if (appId) { query += " AND app_id = ?"; params.push(appId); }
  if (email) { query += " AND email LIKE ? ESCAPE '\\'"; params.push(`%${email.replace(/[\\%_]/g, "\\$&")}%`); }
  if (active === "0" || active === "1") { query += " AND is_active = ?"; params.push(Number(active)); }
  if (archived !== "all") {
    query += archived === "1"
      ? " AND id IN (SELECT license_id FROM license_archive)"
      : " AND id NOT IN (SELECT license_id FROM license_archive)";
  }
  query += " ORDER BY created_at DESC, id DESC LIMIT ?";
  params.push(limit);
  const rows = await env.DB.prepare(query).bind(...params).all();
  return json({ ok: true, count: rows.results.length, licenses: rows.results });
}

async function adminApps(env: Env): Promise<Response> {
  const rows = await env.DB.prepare(
    "SELECT app_id, COUNT(*) AS total, SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) AS active FROM licenses GROUP BY app_id ORDER BY app_id",
  ).all();
  return json({ ok: true, apps: rows.results });
}

async function adminAudit(env: Env): Promise<Response> {
  const rows = await env.DB.prepare("SELECT id, action, license_id, actor, details, created_at FROM admin_audit ORDER BY id DESC LIMIT 100").all();
  return json({ ok: true, events: rows.results });
}
