import { Html } from "@elysiajs/html";

export interface OAuthAuthorizePageProps {
    saraInteHost?: string;
    baseUrl?: string;
    clientId: string;
    clientName: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    state?: string;
    scope?: string;
    resource?: string;
}

export interface OAuthErrorPageProps {
    error: string;
    description: string;
}

function serializeSafeJson(value: unknown): string {
    return JSON.stringify(value)
        .replace(/</g, "\\u003c")
        .replace(/>/g, "\\u003e")
        .replace(/&/g, "\\u0026")
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
}

function formatRedirectHost(redirectUri: string): string {
    try {
        const parsed = new URL(redirectUri);
        return parsed.host || parsed.protocol;
    } catch {
        return redirectUri;
    }
}

export function OAuthErrorPage({ error, description }: OAuthErrorPageProps) {
    return (
        <html lang="zh-TW">
            <head>
                <meta charset="UTF-8" />
                <meta name="viewport" content="width=device-width, initial-scale=1.0" />
                <title>授權請求無效 - Nymph MCP OAuth</title>
                <script src="https://cdn.tailwindcss.com"></script>
            </head>
            <body class="bg-gray-50 text-gray-900 min-h-screen flex items-center justify-center p-6 antialiased">
                <div class="w-full max-w-md bg-white border border-gray-200 rounded-xl shadow-sm p-8">
                    <div class="text-sm font-semibold text-red-600 uppercase tracking-wider mb-2">
                        OAuth Error
                    </div>
                    <h1 class="text-2xl font-bold text-gray-900 mb-3">授權請求無效</h1>
                    <p class="text-sm text-gray-600 mb-4">{description}</p>
                    <div class="bg-gray-100 rounded-lg px-3 py-2 text-xs font-mono text-gray-700">
                        error: {error}
                    </div>
                </div>
            </body>
        </html>
    );
}

export function OAuthAuthorizePage({
    saraInteHost = Bun.env.SARA_INTE_HOST || "https://web-tech.tw/sara",
    baseUrl = Bun.env.BASE_URL || "",
    clientId,
    clientName,
    redirectUri,
    codeChallenge,
    codeChallengeMethod,
    state = "",
    scope = "mcp",
    resource = "",
}: OAuthAuthorizePageProps) {
    const configJson = serializeSafeJson({
        saraInteHost,
        baseUrl,
        clientId,
        clientName,
        redirectUri,
        codeChallenge,
        codeChallengeMethod,
        state,
        scope,
        resource,
    });
    const redirectHost = formatRedirectHost(redirectUri);

    return (
        <html lang="zh-TW">
            <head>
                <meta charset="UTF-8" />
                <meta name="viewport" content="width=device-width, initial-scale=1.0" />
                <title>授權 MCP 存取 - Nymph</title>
                <script src="https://cdn.tailwindcss.com"></script>
                <script defer src="https://cdn.jsdelivr.net/npm/alpinejs@3.x.x/dist/cdn.min.js"></script>
                <style>{`
                    [x-cloak] { display: none !important; }
                `}</style>
                <script>{`
                    function oauthAuthorizeApp(config) {
                        return {
                            isLoading: true,
                            isLoggedIn: false,
                            isSubmitting: false,
                            errorMessage: '',
                            userId: '',
                            nickname: '',
                            email: '',
                            saraLoginUrl: config.saraInteHost,

                            getEndpoint(path) {
                                const apiBaseUrl = new URL(config.baseUrl || '', window.location.origin);
                                const normalized = apiBaseUrl.href.endsWith('/') ? apiBaseUrl.href : apiBaseUrl.href + '/';
                                return new URL(path, normalized).href;
                            },

                            async init() {
                                const loginUrl = new URL(config.saraInteHost, window.location.origin);
                                loginUrl.searchParams.set('refer', window.location.href);
                                this.saraLoginUrl = loginUrl.toString();

                                // TODO(security): Reuses Sara's existing unified_token localStorage convention shared with TokensPage.
                                const saraToken = localStorage.getItem('unified_token');
                                if (!saraToken) {
                                    this.isLoading = false;
                                    return;
                                }

                                try {
                                    const res = await fetch(this.getEndpoint('mcp/me'), {
                                        headers: {
                                            'Authorization': ['SARA', saraToken].join(' '),
                                        },
                                    });
                                    if (!res.ok) {
                                        if (res.status === 401) {
                                            localStorage.removeItem('unified_token');
                                        }
                                        return;
                                    }

                                    const data = await res.json();
                                    this.userId = data.id || '';
                                    this.nickname = (data.profile && data.profile.nickname) || '';
                                    this.email = (data.profile && data.profile.email) || '';
                                    this.isLoggedIn = true;
                                } catch (err) {
                                    console.warn('Sara verification failed:', err);
                                } finally {
                                    this.isLoading = false;
                                }
                            },

                            async approve() {
                                const saraToken = localStorage.getItem('unified_token');
                                if (!saraToken) {
                                    this.isLoggedIn = false;
                                    return;
                                }

                                this.isSubmitting = true;
                                this.errorMessage = '';
                                try {
                                    const res = await fetch(this.getEndpoint('oauth/authorize/approve'), {
                                        method: 'POST',
                                        headers: {
                                            'Content-Type': 'application/json',
                                            'Authorization': ['SARA', saraToken].join(' '),
                                        },
                                        body: JSON.stringify({
                                            client_id: config.clientId,
                                            redirect_uri: config.redirectUri,
                                            code_challenge: config.codeChallenge,
                                            code_challenge_method: config.codeChallengeMethod,
                                            state: config.state,
                                            scope: config.scope,
                                            resource: config.resource,
                                        }),
                                    });

                                    const data = await res.json();
                                    if (!res.ok || !data.redirectUrl) {
                                        if (res.status === 401) {
                                            localStorage.removeItem('unified_token');
                                            this.isLoggedIn = false;
                                        }
                                        this.errorMessage = data.error_description || data.error || '授權失敗，請重試';
                                        return;
                                    }

                                    window.location.href = data.redirectUrl;
                                } catch (err) {
                                    this.errorMessage = '授權連線發生錯誤，請稍後再試';
                                } finally {
                                    this.isSubmitting = false;
                                }
                            },

                            deny() {
                                const target = new URL(config.redirectUri);
                                target.searchParams.set('error', 'access_denied');
                                target.searchParams.set('error_description', 'User denied the authorization request');
                                if (config.state) {
                                    target.searchParams.set('state', config.state);
                                }
                                window.location.href = target.toString();
                            },
                        };
                    }
                `}</script>
            </head>
            <body
                class="bg-gray-50 text-gray-900 min-h-screen flex items-center justify-center p-6 antialiased"
                x-data={`oauthAuthorizeApp(${configJson})`}
            >
                <div class="w-full max-w-md bg-white border border-gray-200 rounded-xl shadow-sm p-8">
                    <div class="flex items-center justify-between mb-6">
                        <span class="text-xs font-semibold uppercase tracking-wider text-indigo-600">
                            Nymph MCP OAuth
                        </span>
                        <span class="text-xs text-gray-500">Web Tech TW</span>
                    </div>

                    <h1 class="text-2xl font-bold text-gray-900 mb-2">授權存取 Nymph MCP</h1>
                    <p class="text-sm text-gray-600 mb-6">
                        應用程式 <strong class="text-gray-900">{clientName}</strong> 請求存取你的 Nymph MCP 服務。授權後系統將自動為你簽發一組 MCP 權杖，你隨時可在權杖管理頁面撤銷。
                    </p>

                    <div class="bg-gray-50 border border-gray-200 rounded-lg p-4 mb-6 space-y-2 text-xs text-gray-600">
                        <div class="flex justify-between gap-2">
                            <span class="text-gray-500">用戶端名稱</span>
                            <span class="font-medium text-gray-900 text-right">{clientName}</span>
                        </div>
                        <div class="flex justify-between gap-2">
                            <span class="text-gray-500">回呼位址</span>
                            <span class="font-mono text-gray-900 text-right break-all">{redirectHost}</span>
                        </div>
                        <div class="flex justify-between gap-2">
                            <span class="text-gray-500">權限範圍</span>
                            <span class="font-mono text-gray-900">{scope || "mcp"}</span>
                        </div>
                    </div>

                    <div x-show="isLoading" class="text-center py-6 text-sm text-gray-500">
                        正在確認 Sara 登入狀態...
                    </div>

                    <div x-cloak x-show="!isLoading && !isLoggedIn" class="space-y-4">
                        <p class="text-sm text-gray-600">
                            請先透過 Sara 身分認證登入，完成後會自動返回此頁進行授權。
                        </p>
                        <a
                            x-bind:href="saraLoginUrl"
                            class="block w-full text-center bg-gray-900 hover:bg-gray-800 text-white font-medium py-2.5 px-4 rounded-lg transition-colors"
                        >
                            使用 Sara 登入
                        </a>
                        <button
                            type="button"
                            x-on:click="deny()"
                            class="w-full border border-gray-300 hover:bg-gray-50 text-gray-700 font-medium py-2.5 px-4 rounded-lg transition-colors"
                        >
                            取消並拒絕
                        </button>
                    </div>

                    <div x-cloak x-show="!isLoading && isLoggedIn" class="space-y-4">
                        <div class="bg-indigo-50 border border-indigo-100 rounded-lg px-4 py-3 text-sm">
                            <div class="text-xs text-indigo-700 mb-0.5">目前登入帳號</div>
                            <div class="font-semibold text-gray-900" x-text="nickname || userId"></div>
                            <div class="text-xs text-gray-600" x-text="email"></div>
                        </div>

                        <div
                            x-show="errorMessage"
                            class="bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg px-4 py-3"
                            x-text="errorMessage"
                        ></div>

                        <button
                            type="button"
                            x-on:click="approve()"
                            x-bind:disabled="isSubmitting"
                            class="w-full bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-medium py-2.5 px-4 rounded-lg transition-colors"
                        >
                            <span x-show="!isSubmitting">授權並自動簽發 MCP 權杖</span>
                            <span x-show="isSubmitting">授權處理中...</span>
                        </button>
                        <button
                            type="button"
                            x-on:click="deny()"
                            x-bind:disabled="isSubmitting"
                            class="w-full border border-gray-300 hover:bg-gray-50 disabled:opacity-50 text-gray-700 font-medium py-2.5 px-4 rounded-lg transition-colors"
                        >
                            拒絕授權
                        </button>
                    </div>
                </div>
            </body>
        </html>
    );
}
