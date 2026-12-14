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

        const client = await findOAuthClient(clientId);
        if (!client) {
            set.status = 400;
            return (
                <OAuthErrorPage
                    error="invalid_client"
                    description="找不到已註冊的 client_id。"
                />
            );
        }

        if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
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

        const client = await findOAuthClient(clientId);
        if (!client) {
            return oauthJsonError(400, "invalid_client", "Unknown client_id");
        }

        if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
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

        const client = await findOAuthClient(clientId);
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
