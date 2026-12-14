import { Elysia } from "elysia";
import { html, Html } from "@elysiajs/html";
import { authPlugin } from "../plugins/auth";
import { OAuthAuthorizePage, OAuthErrorPage } from "../views/oauth-authorize";
import {
    createOAuthClient,
    findOAuthClient,
    createOAuthAuthCode,
    consumeOAuthAuthCode,
    verifyPkceS256,
    verifySecretHash,
    type OAuthTokenEndpointAuthMethod,
} from "../databases/models/oauth";
import { createMcpToken } from "../databases/models/mcp-token";
import { cacheUserProfile } from "../databases/models/user-profile";
import type { IOAuthClientRecord } from "../databases/models/oauth";

const saraInteHost = Bun.env.SARA_INTE_HOST || "https://web-tech.tw/sara";

const BLOCKED_REDIRECT_PROTOCOLS = new Set([
    "javascript:",
    "data:",
    "vbscript:",
    "file:",
    "blob:",
]);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const PKCE_CHALLENGE_REGEX = /^[A-Za-z0-9_-]{43,128}$/;

const CIMD_FETCH_TIMEOUT_MS = 5_000;
const CIMD_MAX_DOCUMENT_BYTES = 256 * 1024;
const CIMD_DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const CIMD_MAX_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

interface CimdCacheEntry {
    client: IOAuthClientRecord;
    expiresAt: number;
}

const cimdCache = new Map<string, CimdCacheEntry>();

export class CimdDiscoveryError extends Error {
    constructor(
        message: string,
        public readonly transient: boolean,
    ) {
        super(message);
        this.name = "CimdDiscoveryError";
    }
}

function resolveRequestOrigin(request: Request): string {
    const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
    const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
    const hostHeader = request.headers.get("host")?.split(",")[0]?.trim();

    if (forwardedProto && (forwardedHost || hostHeader)) {
        return `${forwardedProto}://${forwardedHost || hostHeader}`.replace(/\/+$/, "");
    }

    try {
        const parsed = new URL(request.url);
        const host = forwardedHost || hostHeader || parsed.host;
        const proto = forwardedProto ? `${forwardedProto}:` : parsed.protocol;
        return `${proto}//${host}`.replace(/\/+$/, "");
    } catch {
        return "http://localhost";
    }
}

export function resolvePublicBaseUrl(request: Request): string {
    const origin = resolveRequestOrigin(request);
    const configured = Bun.env.BASE_URL?.trim();

    if (!configured) {
        return origin;
    }

    if (/^https?:\/\//i.test(configured)) {
        return configured.replace(/\/+$/, "");
    }

    const normalizedPath = configured.startsWith("/") ? configured : `/${configured}`;
    try {
        return new URL(normalizedPath, `${origin}/`).href.replace(/\/+$/, "");
    } catch {
        return `${origin}${normalizedPath}`.replace(/\/+$/, "");
    }
}

export function isValidRedirectUri(uri: string): boolean {
    if (typeof uri !== "string" || uri.length === 0 || uri.length > 2048) {
        return false;
    }

    let parsed: URL;
    try {
        parsed = new URL(uri);
    } catch {
        return false;
    }

    const protocol = parsed.protocol.toLowerCase();
    if (BLOCKED_REDIRECT_PROTOCOLS.has(protocol)) {
        return false;
    }

    if (parsed.hash) {
        // RFC 6749 §3.1.2: redirect_uri must not include a fragment component
        return false;
    }

    if (protocol === "https:") {
        return Boolean(parsed.hostname);
    }

    if (protocol === "http:") {
        return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    }

    // Allow custom native application URI schemes (RFC 8252) e.g. cursor://, vscode://
    return /^[a-z][a-z0-9+.-]*:$/.test(protocol);
}

export function isCimdClientId(clientId: string): boolean {
    if (typeof clientId !== "string" || clientId.length === 0) return false;

    let url: URL;
    try {
        url = new URL(clientId);
    } catch {
        return false;
    }

    if (url.protocol !== "https:" || url.username || url.password) return false;
    if (!url.hostname || url.pathname === "/" || !url.pathname) return false;
    if (url.hash) return false;
    const rawPath = clientId.includes("?")
        ? clientId.slice(clientId.indexOf("/", clientId.indexOf("://") + 3), clientId.indexOf("?"))
        : clientId.slice(clientId.indexOf("/", clientId.indexOf("://") + 3));
    try {
        if (rawPath.split("/").some((segment) => {
            const normalized = decodeURIComponent(segment).toLowerCase();
            return normalized === "." || normalized === "..";
        })) return false;
    } catch {
        return false;
    }

    return true;
}

function isPrivateIpLiteral(hostname: string): boolean {
    const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (normalized === "localhost" || normalized.endsWith(".localhost")) return true;
    if (/^10(?:\.\d{1,3}){3}$/.test(normalized)) return true;
    if (/^127(?:\.\d{1,3}){3}$/.test(normalized)) return true;
    if (/^169\.254(?:\.\d{1,3}){2}$/.test(normalized)) return true;
    if (/^192\.168(?:\.\d{1,3}){2}$/.test(normalized)) return true;
    if (/^172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}$/.test(normalized)) return true;
    if (/^(?:0:0:0:0:0:0:0:1|::1|fe[89ab][0-9a-f]:)/i.test(normalized)) return true;
    if (/^fc[0-9a-f]{2}:|^fd[0-9a-f]{2}:/i.test(normalized)) return true;
    return false;
}

function parseCimdCacheDuration(cacheControl: string | null): number | null {
    if (!cacheControl) return null;
    const maxAge = cacheControl
        .split(",")
        .map((part) => part.trim())
        .find((part) => /^max-age=/i.test(part));
    if (!maxAge) return null;
    const match = maxAge.match(/^max-age\s*=\s*"?(\d+)/i);
    if (!match) return null;
    return Math.min(Number(match[1]) * 1000, CIMD_MAX_CACHE_TTL_MS);
}

function getCimdCacheDuration(response: Response): number {
    const cacheDuration = parseCimdCacheDuration(response.headers.get("cache-control"));
    if (cacheDuration !== null) return cacheDuration;

    const expires = response.headers.get("expires");
    if (expires) {
        const expiresMs = Date.parse(expires);
        if (Number.isFinite(expiresMs)) {
            return Math.min(Math.max(0, expiresMs - Date.now()), CIMD_MAX_CACHE_TTL_MS);
        }
    }

    return CIMD_DEFAULT_CACHE_TTL_MS;
}

export function matchesCimdRedirectUri(
    registeredUri: string,
    requestedUri: string,
): boolean {
    if (registeredUri === requestedUri) return true;

    let registered: URL;
    let requested: URL;
    try {
        registered = new URL(registeredUri);
        requested = new URL(requestedUri);
    } catch {
        return false;
    }

    if (
        registered.protocol !== "http:" ||
        requested.protocol !== "http:" ||
        !LOOPBACK_HOSTS.has(registered.hostname.toLowerCase()) ||
        !LOOPBACK_HOSTS.has(requested.hostname.toLowerCase()) ||
        registered.hostname.toLowerCase() !== requested.hostname.toLowerCase()
    ) {
        return false;
    }

    registered.port = "";
    requested.port = "";
    return registered.toString() === requested.toString();
}

export async function fetchCimdClientMetadata(
    clientId: string,
): Promise<IOAuthClientRecord> {
    if (!isCimdClientId(clientId)) {
        throw new CimdDiscoveryError("Invalid Client Identifier URL", false);
    }

    const cached = cimdCache.get(clientId);
    if (cached && cached.expiresAt > Date.now()) return cached.client;
    if (cached) cimdCache.delete(clientId);

    const parsedUrl = new URL(clientId);
    if (isPrivateIpLiteral(parsedUrl.hostname)) {
        throw new CimdDiscoveryError("Client Identifier URL is not publicly accessible", false);
    }

    let response: Response;
    try {
        response = await fetch(clientId, {
            headers: { Accept: "application/json" },
            redirect: "manual",
            signal: AbortSignal.timeout(CIMD_FETCH_TIMEOUT_MS),
        });
    } catch (error) {
        throw new CimdDiscoveryError(
            error instanceof Error ? `Failed to fetch Client ID Metadata Document: ${error.message}` : "Failed to fetch Client ID Metadata Document",
            true,
        );
    }

    if (response.status >= 300 && response.status < 400) {
        throw new CimdDiscoveryError("Client ID Metadata Document must not redirect", false);
    }
    if (response.status !== 200) {
        throw new CimdDiscoveryError(
            `Client ID Metadata Document fetch returned HTTP ${response.status}`,
            response.status === 408 || response.status === 429 || response.status >= 500,
        );
    }

    let text: string;
    try {
        text = await response.text();
    } catch {
        throw new CimdDiscoveryError("Failed to read Client ID Metadata Document", true);
    }
    if (new TextEncoder().encode(text).byteLength > CIMD_MAX_DOCUMENT_BYTES) {
        throw new CimdDiscoveryError("Client ID Metadata Document is too large", false);
    }

    let metadata: Record<string, unknown>;
    try {
        metadata = JSON.parse(text) as Record<string, unknown>;
    } catch {
        throw new CimdDiscoveryError("Client ID Metadata Document is not valid JSON", false);
    }
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        throw new CimdDiscoveryError("Client ID Metadata Document is not a JSON object", false);
    }

    if (metadata.client_id !== clientId) {
        throw new CimdDiscoveryError("Client ID Metadata Document client_id mismatch", false);
    }
    if (!Array.isArray(metadata.redirect_uris) || metadata.redirect_uris.length === 0) {
        throw new CimdDiscoveryError("Client ID Metadata Document has no redirect_uris", false);
    }

    const redirectUris: string[] = [];
    for (const uri of metadata.redirect_uris) {
        if (typeof uri !== "string" || !isValidRedirectUri(uri)) {
            throw new CimdDiscoveryError("Client ID Metadata Document contains an invalid redirect_uri", false);
        }
        redirectUris.push(uri);
    }

    const grantTypes = Array.isArray(metadata.grant_types)
        ? metadata.grant_types.filter((value): value is string => typeof value === "string")
        : ["authorization_code"];
    const responseTypes = Array.isArray(metadata.response_types)
        ? metadata.response_types.filter((value): value is string => typeof value === "string")
        : ["code"];
    if (!grantTypes.includes("authorization_code")) {
        throw new CimdDiscoveryError("Client ID Metadata Document does not support authorization_code", false);
    }
    if (!responseTypes.includes("code")) {
        throw new CimdDiscoveryError("Client ID Metadata Document does not support code response type", false);
    }

    const tokenEndpointAuthMethod =
        typeof metadata.token_endpoint_auth_method === "string"
            ? metadata.token_endpoint_auth_method
            : "none";
    if (tokenEndpointAuthMethod !== "none") {
        throw new CimdDiscoveryError("CIMD clients must use public client authentication", false);
    }
    if ("client_secret" in metadata || "client_secret_expires_at" in metadata) {
        throw new CimdDiscoveryError("Client ID Metadata Document must not contain a client secret", false);
    }
    if ("jwks" in metadata && "jwks_uri" in metadata) {
        throw new CimdDiscoveryError("Client ID Metadata Document must not contain both jwks and jwks_uri", false);
    }

    const clientName =
        typeof metadata.client_name === "string" && metadata.client_name.trim()
            ? metadata.client_name.trim().slice(0, 120)
            : clientId;

    const client: IOAuthClientRecord = {
        clientId,
        clientName,
        redirectUris,
        grantTypes: ["authorization_code"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
    };

    const cacheDuration = getCimdCacheDuration(response);
    cimdCache.set(clientId, {
        client,
        expiresAt: Date.now() + Math.max(60 * 1000, cacheDuration),
    });
    return client;
}

export async function resolveOAuthClient(
    clientId: string,
): Promise<IOAuthClientRecord | null> {
    const registeredClient = await findOAuthClient(clientId);
    if (registeredClient) return registeredClient;
    if (!isCimdClientId(clientId)) return null;

    return fetchCimdClientMetadata(clientId);
}

function buildProtectedResourceMetadata(baseUrl: string) {
    return {
        resource: `${baseUrl}/mcp`,
        authorization_servers: [baseUrl],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp"],
    };
}

function buildAuthorizationServerMetadata(baseUrl: string) {
    return {
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/oauth/authorize`,
        token_endpoint: `${baseUrl}/oauth/token`,
        registration_endpoint: `${baseUrl}/oauth/register`,
        client_id_metadata_document_supported: true,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
        scopes_supported: ["mcp"],
    };
}

function oauthJsonError(
    status: number,
    error: string,
    description: string,
): Response {
    return new Response(
        JSON.stringify({
            error,
            error_description: description,
        }),
        {
            status,
            headers: {
                "Content-Type": "application/json",
                "Cache-Control": "no-store",
                Pragma: "no-cache",
            },
        },
    );
}

async function parseTokenRequestBody(
    request: Request,
    parsedBody: unknown,
): Promise<Record<string, string>> {
    const contentType = (request.headers.get("content-type") || "").toLowerCase();

    if (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
        const record: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsedBody as Record<string, unknown>)) {
            if (typeof v === "string") {
                record[k] = v;
            }
        }
        if (Object.keys(record).length > 0) {
            return record;
        }
    }

    if (typeof parsedBody === "string" && parsedBody.length > 0) {
        if (contentType.includes("application/json")) {
            try {
                const json = JSON.parse(parsedBody) as Record<string, unknown>;
                const record: Record<string, string> = {};
                for (const [k, v] of Object.entries(json)) {
                    if (typeof v === "string") record[k] = v;
                }
                return record;
            } catch {
                return {};
            }
        }
        const params = new URLSearchParams(parsedBody);
        return Object.fromEntries(params.entries());
    }

    try {
        const raw = await request.text();
        if (!raw) return {};
        if (contentType.includes("application/json")) {
            const json = JSON.parse(raw) as Record<string, unknown>;
            const record: Record<string, string> = {};
            for (const [k, v] of Object.entries(json)) {
                if (typeof v === "string") record[k] = v;
            }
            return record;
        }
        return Object.fromEntries(new URLSearchParams(raw).entries());
    } catch {
        return {};
    }
}

export const oauthRoutes = new Elysia()
    .use(html())
    .use(authPlugin)
    // RFC 9728 Protected Resource Metadata
    .get("/.well-known/oauth-protected-resource", ({ request }) => {
        return buildProtectedResourceMetadata(resolvePublicBaseUrl(request));
    })
    .get("/.well-known/oauth-protected-resource/mcp", ({ request }) => {
        return buildProtectedResourceMetadata(resolvePublicBaseUrl(request));
    })
    // RFC 8414 Authorization Server Metadata
    .get("/.well-known/oauth-authorization-server", ({ request }) => {
        return buildAuthorizationServerMetadata(resolvePublicBaseUrl(request));
    })
    // OIDC Discovery 1.0 (path-appended metadata endpoint for path-based issuers)
    .get("/.well-known/openid-configuration", ({ request }) => {
        return buildAuthorizationServerMetadata(resolvePublicBaseUrl(request));
    })
    // RFC 7591 Dynamic Client Registration
    .post("/oauth/register", async ({ body, set }) => {
        const payload = (body || {}) as {
            client_name?: unknown;
            redirect_uris?: unknown;
            token_endpoint_auth_method?: unknown;
        };

        if (!Array.isArray(payload.redirect_uris) || payload.redirect_uris.length === 0) {
            return oauthJsonError(
                400,
                "invalid_redirect_uri",
                "redirect_uris must be a non-empty array of valid URIs",
            );
        }

        if (payload.redirect_uris.length > 10) {
            return oauthJsonError(
                400,
                "invalid_client_metadata",
                "Too many redirect_uris (max 10)",
            );
        }

        const redirectUris: string[] = [];
        for (const uri of payload.redirect_uris) {
            if (typeof uri !== "string" || !isValidRedirectUri(uri)) {
                return oauthJsonError(
                    400,
                    "invalid_redirect_uri",
                    "One or more redirect_uris are invalid or disallowed",
                );
            }
            redirectUris.push(uri);
        }

        const rawAuthMethod =
            typeof payload.token_endpoint_auth_method === "string"
                ? payload.token_endpoint_auth_method
                : "none";

        if (rawAuthMethod !== "none" && rawAuthMethod !== "client_secret_post") {
            return oauthJsonError(
                400,
                "invalid_client_metadata",
                "Unsupported token_endpoint_auth_method; expected 'none' or 'client_secret_post'",
            );
        }

        const clientName =
            typeof payload.client_name === "string" && payload.client_name.trim()
                ? payload.client_name.trim()
                : "MCP Client";

        const { client, clientSecret } = await createOAuthClient({
            clientName,
            redirectUris,
            tokenEndpointAuthMethod: rawAuthMethod as OAuthTokenEndpointAuthMethod,
        });

        set.status = 201;
        set.headers["cache-control"] = "no-store";
        set.headers["pragma"] = "no-cache";

        return {
            client_id: client.clientId,
            ...(clientSecret ? { client_secret: clientSecret } : {}),
            client_name: client.clientName,
            redirect_uris: client.redirectUris,
            grant_types: client.grantTypes,
            response_types: client.responseTypes,
            token_endpoint_auth_method: client.tokenEndpointAuthMethod,
            client_id_issued_at: Math.floor((client.createdAt?.getTime() ?? Date.now()) / 1000),
        };
    })
    // OAuth 2.1 Authorization Endpoint (Browser Consent Page)
    .get("/oauth/authorize", async ({ query, set }) => {
        set.headers["x-frame-options"] = "DENY";
        set.headers["content-security-policy"] = "frame-ancestors 'none'";
        set.headers["cache-control"] = "no-store";

        const responseType = query?.response_type || "";
        const clientId = query?.client_id || "";
        const redirectUri = query?.redirect_uri || "";
        const codeChallenge = query?.code_challenge || "";
        const codeChallengeMethod = query?.code_challenge_method || "";
        const state = query?.state || "";
        const scope = query?.scope || "mcp";
        const resource = query?.resource || "";

        if (responseType !== "code") {
            set.status = 400;
            return (
                <OAuthErrorPage
                    error="unsupported_response_type"
                    description="僅支援 response_type=code。"
                />
            );
        }

        let client: IOAuthClientRecord | null;
        try {
            client = await resolveOAuthClient(clientId);
        } catch (error) {
            if (error instanceof CimdDiscoveryError && error.transient) {
                set.status = 503;
                return (
                    <OAuthErrorPage
                        error="temporarily_unavailable"
                        description="暫時無法取得 OAuth client metadata。"
                    />
                );
            }
            set.status = 400;
            return (
                <OAuthErrorPage
                    error="invalid_client"
                    description="無法取得或驗證 OAuth client metadata。"
                />
            );
        }
        if (!client) {
            set.status = 400;
            return (
                <OAuthErrorPage
                    error="invalid_client"
                    description="找不到已註冊的 client_id。"
                />
            );
        }

        const redirectMatches = isCimdClientId(clientId)
            ? client.redirectUris.some((uri) => matchesCimdRedirectUri(uri, redirectUri))
            : client.redirectUris.includes(redirectUri);
        if (!redirectUri || !redirectMatches) {
            set.status = 400;
            return (
                <OAuthErrorPage
                    error="invalid_redirect_uri"
                    description="redirect_uri 與已註冊的回呼位址不符。"
                />
            );
        }

        if (codeChallengeMethod !== "S256" || !PKCE_CHALLENGE_REGEX.test(codeChallenge)) {
            set.status = 400;
            return (
                <OAuthErrorPage
                    error="invalid_request"
                    description="必須提供有效的 PKCE S256 code_challenge。"
                />
            );
        }

        return (
            <OAuthAuthorizePage
                saraInteHost={saraInteHost}
                baseUrl={Bun.env.BASE_URL || ""}
                clientId={client.clientId}
                clientName={client.clientName}
                redirectUri={redirectUri}
                codeChallenge={codeChallenge}
                codeChallengeMethod={codeChallengeMethod}
                state={state}
                scope={scope}
                resource={resource}
            />
        );
    })
    // User approval endpoint (authenticated via Sara token from consent page)
    .post("/oauth/authorize/approve", async ({ auth, body }) => {
        if (!auth) {
            return oauthJsonError(401, "unauthorized", "Missing or invalid Sara authentication");
        }

        const payload = (body || {}) as {
            client_id?: unknown;
            redirect_uri?: unknown;
            code_challenge?: unknown;
            code_challenge_method?: unknown;
            state?: unknown;
            scope?: unknown;
            resource?: unknown;
        };

        const clientId = typeof payload.client_id === "string" ? payload.client_id : "";
        const redirectUri = typeof payload.redirect_uri === "string" ? payload.redirect_uri : "";
        const codeChallenge = typeof payload.code_challenge === "string" ? payload.code_challenge : "";
        const codeChallengeMethod =
            typeof payload.code_challenge_method === "string" ? payload.code_challenge_method : "";
        const state = typeof payload.state === "string" ? payload.state : "";
        const scope = typeof payload.scope === "string" && payload.scope.trim() ? payload.scope.trim() : "mcp";
        const resource = typeof payload.resource === "string" ? payload.resource : undefined;

        let client: IOAuthClientRecord | null;
        try {
            client = await resolveOAuthClient(clientId);
        } catch (error) {
            if (error instanceof CimdDiscoveryError && error.transient) {
                return oauthJsonError(503, "temporarily_unavailable", "Unable to retrieve client metadata");
            }
            return oauthJsonError(400, "invalid_client", "Unable to retrieve or validate client metadata");
        }
        if (!client) {
            return oauthJsonError(400, "invalid_client", "Unknown client_id");
        }

        const redirectMatches = isCimdClientId(clientId)
            ? client.redirectUris.some((uri) => matchesCimdRedirectUri(uri, redirectUri))
            : client.redirectUris.includes(redirectUri);
        if (!redirectUri || !redirectMatches) {
            return oauthJsonError(400, "invalid_redirect_uri", "redirect_uri is not registered for this client");
        }

        if (codeChallengeMethod !== "S256" || !PKCE_CHALLENGE_REGEX.test(codeChallenge)) {
            return oauthJsonError(400, "invalid_request", "Valid PKCE S256 code_challenge is required");
        }

        if (auth.metadata?.profile) {
            await cacheUserProfile(auth.id, auth.metadata.profile);
        }

        const authCode = await createOAuthAuthCode({
            userId: auth.id,
            clientId: client.clientId,
            clientName: client.clientName,
            redirectUri,
            codeChallenge,
            codeChallengeMethod: "S256",
            scope,
            resource,
        });

        const redirectTarget = new URL(redirectUri);
        redirectTarget.searchParams.set("code", authCode.code);
        if (state) {
            redirectTarget.searchParams.set("state", state);
        }

        return new Response(
            JSON.stringify({
                redirectUrl: redirectTarget.toString(),
            }),
            {
                status: 200,
                headers: {
                    "Content-Type": "application/json",
                    "Cache-Control": "no-store",
                    Pragma: "no-cache",
                },
            },
        );
    })
    // OAuth 2.1 Token Endpoint -> Auto-issues an MCP token for the authorized user
    .post("/oauth/token", async ({ request, body }) => {
        const params = await parseTokenRequestBody(request, body);
        const grantType = params.grant_type || "";
        const code = params.code || "";
        const redirectUri = params.redirect_uri || "";
        const clientId = params.client_id || "";
        const codeVerifier = params.code_verifier || "";
        const clientSecret = params.client_secret || "";

        if (grantType !== "authorization_code") {
            return oauthJsonError(
                400,
                "unsupported_grant_type",
                "Only authorization_code grant_type is supported",
            );
        }

        if (!code || !redirectUri || !clientId || !codeVerifier) {
            return oauthJsonError(
                400,
                "invalid_request",
                "Missing required parameters: code, redirect_uri, client_id, code_verifier",
            );
        }

        let client: IOAuthClientRecord | null;
        try {
            client = await resolveOAuthClient(clientId);
        } catch (error) {
            if (error instanceof CimdDiscoveryError && error.transient) {
                return oauthJsonError(503, "temporarily_unavailable", "Unable to retrieve client metadata");
            }
            return oauthJsonError(400, "invalid_client", "Unable to retrieve or validate client metadata");
        }
        if (!client) {
            return oauthJsonError(401, "invalid_client", "Unknown client_id");
        }

        if (client.tokenEndpointAuthMethod === "client_secret_post") {
            if (!clientSecret || !client.clientSecretHash || !verifySecretHash(clientSecret, client.clientSecretHash)) {
                return oauthJsonError(401, "invalid_client", "Invalid client_secret");
            }
        }

        const authCode = await consumeOAuthAuthCode(code);
        if (!authCode) {
            return oauthJsonError(400, "invalid_grant", "Authorization code is invalid, expired, or already used");
        }

        if (authCode.clientId !== clientId) {
            console.warn("[OAuth /oauth/token] client_id mismatch", {
                expectedClientId: authCode.clientId,
                receivedClientId: clientId,
            });
            return oauthJsonError(400, "invalid_grant", "Authorization code does not match client_id");
        }

        if (authCode.redirectUri !== redirectUri) {
            console.warn("[OAuth /oauth/token] redirect_uri mismatch", {
                clientId,
                expectedRedirectUri: authCode.redirectUri,
                receivedRedirectUri: redirectUri,
            });
            return oauthJsonError(400, "invalid_grant", "Authorization code does not match redirect_uri");
        }

        if (!verifyPkceS256(codeVerifier, authCode.codeChallenge)) {
            return oauthJsonError(400, "invalid_grant", "Invalid PKCE code_verifier");
        }

        // Automatically issue a persistent MCP token for the user
        const label = `OAuth: ${authCode.clientName}`.slice(0, 120);
        const tokenDoc = await createMcpToken(authCode.userId, label);

        return new Response(
            JSON.stringify({
                access_token: tokenDoc.token,
                token_type: "Bearer",
                scope: authCode.scope || "mcp",
            }),
            {
                status: 200,
                headers: {
                    "Content-Type": "application/json",
                    "Cache-Control": "no-store",
                    Pragma: "no-cache",
                },
            },
        );
    });
