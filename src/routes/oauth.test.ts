import { describe, it, expect, beforeAll, mock } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { sign } from "jsonwebtoken";
import { Elysia } from "elysia";
import { SARA_ISSUER_IDENTITY, useCache } from "../utils/sara-token";
import type { HttpServer } from "./index";
import {
    CimdDiscoveryError,
    fetchCimdClientMetadata,
    isCimdClientId,
    matchesCimdRedirectUri,
    oauthRoutes,
    resolvePublicBaseUrl,
} from "./oauth";
import { McpProvider } from "../providers/mcp";
import { listMcpTokens } from "../databases/models/mcp-token";

function createPkcePair(): { verifier: string; challenge: string } {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    return { verifier, challenge };
}

describe("MCP OAuth 2.1 Authorization & Auto MCP Token Issuance", () => {
    let app: HttpServer;
    let saraToken: string;
    const testUserId = "usr_oauth_777";

    beforeAll(async () => {
        const { privateKey, publicKey } = generateKeyPairSync("ec", {
            namedCurve: "prime256v1",
            publicKeyEncoding: { type: "spki", format: "pem" },
            privateKeyEncoding: { type: "pkcs8", format: "pem" },
        });

        process.env.SARA_PUBLIC_KEY = publicKey;
        process.env.SARA_AUDIENCE_URL = "https://web-tech.tw";
        useCache().set("sara_token:tok_oauth_test_1", true, 3600);

        saraToken = sign(
            {
                sub: testUserId,
                jti: "tok_oauth_test_1",
                user: {
                    _id: testUserId,
                    nickname: "OAuth Tester",
                    email: "oauth@example.com",
                    avatar_hash: "d41d8cd98f00b204e9800998ecf8427e",
                },
            },
            privateKey,
            {
                algorithm: "ES256",
                issuer: SARA_ISSUER_IDENTITY,
                audience: "https://web-tech.tw",
            },
        );

        app = new Elysia().use(oauthRoutes);
        const mcpProvider = new McpProvider({ server: app, path: "/mcp" });
        await mcpProvider.start();
    });

    it("returns RFC 9728 WWW-Authenticate header on unauthenticated /mcp requests", async () => {
        const res = await app.handle(
            new Request("http://localhost:3000/mcp", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
            }),
        );

        expect(res.status).toBe(401);
        const wwwAuth = res.headers.get("www-authenticate");
        expect(wwwAuth).toContain("Bearer");
        expect(wwwAuth).toContain("resource_metadata=");
        expect(wwwAuth).toContain("/.well-known/oauth-protected-resource");
    });

    it("serves RFC 9728 protected resource and RFC 8414 authorization server metadata", async () => {
        const prRes = await app.handle(
            new Request("http://localhost:3000/.well-known/oauth-protected-resource"),
        );
        expect(prRes.status).toBe(200);
        const prMeta = (await prRes.json()) as {
            resource: string;
            authorization_servers: string[];
            bearer_methods_supported: string[];
        };
        expect(prMeta.resource).toBe("http://localhost:3000/mcp");
        expect(prMeta.authorization_servers).toEqual(["http://localhost:3000"]);
        expect(prMeta.bearer_methods_supported).toContain("header");

        const prMcpRes = await app.handle(
            new Request("http://localhost:3000/.well-known/oauth-protected-resource/mcp"),
        );
        expect(prMcpRes.status).toBe(200);

        const asRes = await app.handle(
            new Request("http://localhost:3000/.well-known/oauth-authorization-server"),
        );
        expect(asRes.status).toBe(200);
        const asMeta = (await asRes.json()) as {
            issuer: string;
            authorization_endpoint: string;
            token_endpoint: string;
            registration_endpoint: string;
            code_challenge_methods_supported: string[];
        };
        expect(asMeta.issuer).toBe("http://localhost:3000");
        expect(asMeta.authorization_endpoint).toBe("http://localhost:3000/oauth/authorize");
        expect(asMeta.token_endpoint).toBe("http://localhost:3000/oauth/token");
        expect(asMeta.registration_endpoint).toBe("http://localhost:3000/oauth/register");
        expect(asMeta.code_challenge_methods_supported).toContain("S256");
    });

    it("validates and resolves Client ID Metadata Documents", async () => {
        expect(isCimdClientId("https://client.example.com/oauth/client.json")).toBe(true);
        expect(isCimdClientId("http://client.example.com/oauth/client.json")).toBe(false);
        expect(isCimdClientId("https://client.example.com/")).toBe(false);
        expect(isCimdClientId("https://user:pass@client.example.com/client.json")).toBe(false);
        expect(isCimdClientId("https://client.example.com/a/../client.json")).toBe(false);
        expect(matchesCimdRedirectUri(
            "http://127.0.0.1/callback",
            "http://127.0.0.1:43210/callback",
        )).toBe(true);

        const originalFetch = globalThis.fetch;
        const clientId = "https://client.example.com/oauth/nymph-client.json";
        globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
            expect(input.toString()).toBe(clientId);
            expect(init?.redirect).toBe("manual");
            expect(new Headers(init?.headers).get("accept")).toBe("application/json");
            return new Response(JSON.stringify({
                client_id: clientId,
                client_name: "CIMD Test Client",
                redirect_uris: ["http://127.0.0.1/callback"],
                grant_types: ["authorization_code"],
                response_types: ["code"],
                token_endpoint_auth_method: "none",
            }), {
                status: 200,
                headers: { "Content-Type": "application/json", "Cache-Control": "max-age=3600" },
            });
        }) as unknown as typeof fetch;

        try {
            const client = await fetchCimdClientMetadata(clientId);
            expect(client.clientId).toBe(clientId);
            expect(client.clientName).toBe("CIMD Test Client");
            expect(client.tokenEndpointAuthMethod).toBe("none");

            await fetchCimdClientMetadata(clientId);
            expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    it("rejects mismatched or symmetric-secret CIMD metadata", async () => {
        const originalFetch = globalThis.fetch;
        const clientId = "https://client.example.com/oauth/bad-client.json";
        globalThis.fetch = mock(async () => new Response(JSON.stringify({
            client_id: "https://other.example.com/client.json",
            client_name: "Bad CIMD",
            redirect_uris: ["https://client.example.com/callback"],
            grant_types: ["authorization_code"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
        }), { status: 200 })) as unknown as typeof fetch;

        try {
            await expect(fetchCimdClientMetadata(clientId)).rejects.toBeInstanceOf(CimdDiscoveryError);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    it("rejects invalid or dangerous redirect_uris during dynamic client registration", async () => {
        const invalidUris = [
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "http://evil.example.com/callback",
            "https://app.example.com/callback#fragment",
        ];

        for (const uri of invalidUris) {
            const res = await app.handle(
                new Request("http://localhost:3000/oauth/register", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        client_name: "Bad Client",
                        redirect_uris: [uri],
                    }),
                }),
            );
            expect(res.status).toBe(400);
            const err = (await res.json()) as { error: string };
            expect(err.error).toBe("invalid_redirect_uri");
        }
    });

    it("completes full OAuth 2.1 PKCE flow, auto-issues MCP token, and authenticates /mcp", async () => {
        const redirectUri = "http://127.0.0.1:43210/callback";

        // 1. Dynamic Client Registration
        const regRes = await app.handle(
            new Request("http://localhost:3000/oauth/register", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    client_name: "Claude Code CLI",
                    redirect_uris: [redirectUri],
                    token_endpoint_auth_method: "none",
                }),
            }),
        );
        expect(regRes.status).toBe(201);
        const regData = (await regRes.json()) as { client_id: string; client_name: string };
        expect(regData.client_id).toStartWith("nymph_client_");
        expect(regData.client_name).toBe("Claude Code CLI");

        // 2. Authorization Consent Page
        const { verifier, challenge } = createPkcePair();
        const state = "state_xyz_123";
        const authUrl = new URL("http://localhost:3000/oauth/authorize");
        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("client_id", regData.client_id);
        authUrl.searchParams.set("redirect_uri", redirectUri);
        authUrl.searchParams.set("code_challenge", challenge);
        authUrl.searchParams.set("code_challenge_method", "S256");
        authUrl.searchParams.set("state", state);

        const authPageRes = await app.handle(new Request(authUrl.toString()));
        expect(authPageRes.status).toBe(200);
        expect(authPageRes.headers.get("x-frame-options")).toBe("DENY");
        const html = await authPageRes.text();
        expect(html).toContain("Claude Code CLI");
        expect(html).toContain("oauthAuthorizeApp");

        // Validate inline script syntax
        const scriptMatches = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g));
        expect(scriptMatches.length).toBeGreaterThan(0);
        const appScript = scriptMatches[0]?.[1] ?? "";
        expect(() => new Function(appScript)).not.toThrow();

        // 3. User approves via Sara token
        const approveRes = await app.handle(
            new Request("http://localhost:3000/oauth/authorize/approve", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `SARA ${saraToken}`,
                },
                body: JSON.stringify({
                    client_id: regData.client_id,
                    redirect_uri: redirectUri,
                    code_challenge: challenge,
                    code_challenge_method: "S256",
                    state,
                    scope: "mcp",
                }),
            }),
        );
        expect(approveRes.status).toBe(200);
        const approveData = (await approveRes.json()) as { redirectUrl: string };
        const callbackUrl = new URL(approveData.redirectUrl);
        expect(callbackUrl.origin + callbackUrl.pathname).toBe(redirectUri);
        expect(callbackUrl.searchParams.get("state")).toBe(state);
        const code = callbackUrl.searchParams.get("code");
        expect(code).toBeTruthy();

        // 4. Token exchange (form-urlencoded per RFC 6749) -> auto-issues MCP token
        const tokenBody = new URLSearchParams({
            grant_type: "authorization_code",
            code: code!,
            redirect_uri: redirectUri,
            client_id: regData.client_id,
            code_verifier: verifier,
        });
        const tokenRes = await app.handle(
            new Request("http://localhost:3000/oauth/token", {
                method: "POST",
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
                body: tokenBody.toString(),
            }),
        );
        expect(tokenRes.status).toBe(200);
        expect(tokenRes.headers.get("cache-control")).toBe("no-store");
        const tokenData = (await tokenRes.json()) as {
            access_token: string;
            token_type: string;
            scope: string;
        };
        expect(tokenData.token_type).toBe("Bearer");
        expect(tokenData.access_token).toStartWith("nfm-");
        expect(tokenData.scope).toBe("mcp");

        // Verify token is recorded in user's MCP tokens list
        const userTokens = await listMcpTokens(testUserId);
        const issued = userTokens.find((t) => t.token === tokenData.access_token);
        expect(issued).toBeDefined();
        expect(issued?.label).toBe("OAuth: Claude Code CLI");

        // 5. Replaying the same authorization code must fail
        const replayRes = await app.handle(
            new Request("http://localhost:3000/oauth/token", {
                method: "POST",
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
                body: tokenBody.toString(),
            }),
        );
        expect(replayRes.status).toBe(400);
        const replayErr = (await replayRes.json()) as { error: string };
        expect(replayErr.error).toBe("invalid_grant");

        // 6. Use auto-issued MCP token directly against /mcp
        const mcpRes = await app.handle(
            new Request("http://localhost:3000/mcp", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Accept: "application/json, text/event-stream",
                    Authorization: `Bearer ${tokenData.access_token}`,
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {
                        protocolVersion: "2024-11-05",
                        capabilities: {},
                        clientInfo: { name: "Claude Code CLI", version: "1.0.0" },
                    },
                }),
            }),
        );
        expect(mcpRes.status).toBe(200);
        const mcpJson = JSON.parse(await mcpRes.text()) as { result: { serverInfo: { name: string } } };
        expect(mcpJson.result.serverInfo.name).toBe("nymph");
    });

    it("rejects wrong PKCE verifier, unregistered redirect_uri, unauthenticated approve, and wrong client_secret", async () => {
        const redirectUri = "https://client.example.com/oauth/cb";
        const regRes = await app.handle(
            new Request("http://localhost:3000/oauth/register", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    client_name: "Confidential Client",
                    redirect_uris: [redirectUri],
                    token_endpoint_auth_method: "client_secret_post",
                }),
            }),
        );
        expect(regRes.status).toBe(201);
        const reg = (await regRes.json()) as { client_id: string; client_secret: string };
        expect(reg.client_secret).toBeTruthy();

        // Unregistered redirect_uri -> 400 error page
        const { challenge } = createPkcePair();
        const badAuthUrl = new URL("http://localhost:3000/oauth/authorize");
        badAuthUrl.searchParams.set("response_type", "code");
        badAuthUrl.searchParams.set("client_id", reg.client_id);
        badAuthUrl.searchParams.set("redirect_uri", "https://attacker.example.com/cb");
        badAuthUrl.searchParams.set("code_challenge", challenge);
        badAuthUrl.searchParams.set("code_challenge_method", "S256");

        const badAuthRes = await app.handle(new Request(badAuthUrl.toString()));
        expect(badAuthRes.status).toBe(400);

        // Unauthenticated approve -> 401
        const unauthApproveRes = await app.handle(
            new Request("http://localhost:3000/oauth/authorize/approve", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    client_id: reg.client_id,
                    redirect_uri: redirectUri,
                    code_challenge: challenge,
                    code_challenge_method: "S256",
                }),
            }),
        );
        expect(unauthApproveRes.status).toBe(401);

        // Valid approve
        const approveRes = await app.handle(
            new Request("http://localhost:3000/oauth/authorize/approve", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `SARA ${saraToken}`,
                },
                body: JSON.stringify({
                    client_id: reg.client_id,
                    redirect_uri: redirectUri,
                    code_challenge: challenge,
                    code_challenge_method: "S256",
                }),
            }),
        );
        const { redirectUrl } = (await approveRes.json()) as { redirectUrl: string };
        const code = new URL(redirectUrl).searchParams.get("code")!;

        // Wrong client_secret -> 401 invalid_client
        const wrongSecretRes = await app.handle(
            new Request("http://localhost:3000/oauth/token", {
                method: "POST",
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({
                    grant_type: "authorization_code",
                    code,
                    redirect_uri: redirectUri,
                    client_id: reg.client_id,
                    client_secret: "wrong_secret",
                    code_verifier: "wrong_verifier_1234567890",
                }).toString(),
            }),
        );
        expect(wrongSecretRes.status).toBe(401);

        // Right client_secret but wrong PKCE verifier -> 400 invalid_grant
        const wrongPkceRes = await app.handle(
            new Request("http://localhost:3000/oauth/token", {
                method: "POST",
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({
                    grant_type: "authorization_code",
                    code,
                    redirect_uri: redirectUri,
                    client_id: reg.client_id,
                    client_secret: reg.client_secret,
                    code_verifier: "wrong_verifier_1234567890",
                }).toString(),
            }),
        );
        expect(wrongPkceRes.status).toBe(400);
        const pkceErr = (await wrongPkceRes.json()) as { error: string };
        expect(pkceErr.error).toBe("invalid_grant");
    });

    it("resolves relative BASE_URL to full RFC 8414 https:// URLs using proxy headers", async () => {
        const prevBaseUrl = Bun.env.BASE_URL;
        Bun.env.BASE_URL = "/nymph/";
        try {
            const reqWithHost = new Request("http://127.0.0.1:3000/.well-known/oauth-authorization-server", {
                headers: {
                    "x-forwarded-proto": "https",
                    "host": "web-tech.tw",
                },
            });
            expect(resolvePublicBaseUrl(reqWithHost)).toBe("https://web-tech.tw/nymph");

            const asRes = await app.handle(reqWithHost);
            expect(asRes.status).toBe(200);
            const asMeta = (await asRes.json()) as {
                issuer: string;
                authorization_endpoint: string;
                token_endpoint: string;
                registration_endpoint: string;
            };
            expect(asMeta.issuer).toBe("https://web-tech.tw/nymph");
            expect(asMeta.authorization_endpoint).toBe("https://web-tech.tw/nymph/oauth/authorize");
            expect(asMeta.token_endpoint).toBe("https://web-tech.tw/nymph/oauth/token");
            expect(asMeta.registration_endpoint).toBe("https://web-tech.tw/nymph/oauth/register");

            const oidcRes = await app.handle(
                new Request("http://127.0.0.1:3000/.well-known/openid-configuration", {
                    headers: {
                        "x-forwarded-proto": "https",
                        "host": "web-tech.tw",
                    },
                }),
            );
            expect(oidcRes.status).toBe(200);
            expect(await oidcRes.json()).toEqual(asMeta);

            const prRes = await app.handle(
                new Request("http://127.0.0.1:3000/.well-known/oauth-protected-resource", {
                    headers: {
                        "x-forwarded-proto": "https",
                        "x-forwarded-host": "web-tech.tw",
                    },
                }),
            );
            expect(prRes.status).toBe(200);
            const prMeta = (await prRes.json()) as { resource: string; authorization_servers: string[] };
            expect(prMeta.resource).toBe("https://web-tech.tw/nymph/mcp");
            expect(prMeta.authorization_servers).toEqual(["https://web-tech.tw/nymph"]);

            Bun.env.BASE_URL = "https://custom.example.com/nymph/";
            expect(resolvePublicBaseUrl(reqWithHost)).toBe("https://custom.example.com/nymph");
        } finally {
            if (prevBaseUrl === undefined) {
                delete Bun.env.BASE_URL;
            } else {
                Bun.env.BASE_URL = prevBaseUrl;
            }
        }
    });
});
