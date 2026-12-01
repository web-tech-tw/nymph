import mongoose, { Schema, type Document } from "mongoose";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { nanoid } from "nanoid";

export type OAuthTokenEndpointAuthMethod = "none" | "client_secret_post";

export interface IOAuthClient {
    clientId: string;
    clientSecretHash?: string;
    clientName: string;
    redirectUris: string[];
    grantTypes: string[];
    responseTypes: string[];
    tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod;
    createdAt?: Date;
    updatedAt?: Date;
}

export type IOAuthClientRecord = IOAuthClient & { _id?: string };

export interface IOAuthClientDocument extends Document {
    _id: string;
    clientId: string;
    clientSecretHash?: string;
    clientName: string;
    redirectUris: string[];
    grantTypes: string[];
    responseTypes: string[];
    tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod;
    createdAt: Date;
    updatedAt: Date;
}

const OAuthClientSchema = new Schema<IOAuthClientDocument>(
    {
        _id: { type: String, default: () => nanoid() },
        clientId: { type: String, required: true, unique: true, index: true },
        clientSecretHash: { type: String },
        clientName: { type: String, required: true, default: "MCP Client" },
        redirectUris: { type: [String], required: true },
        grantTypes: { type: [String], required: true, default: ["authorization_code"] },
        responseTypes: { type: [String], required: true, default: ["code"] },
        tokenEndpointAuthMethod: {
            type: String,
            required: true,
            enum: ["none", "client_secret_post"],
            default: "none",
        },
    },
    {
        timestamps: true,
        collection: "oauth_clients",
    },
);

export const OAuthClientModel: mongoose.Model<IOAuthClientDocument> =
    (mongoose.models.OAuthClient as mongoose.Model<IOAuthClientDocument>) ||
    mongoose.model<IOAuthClientDocument>("OAuthClient", OAuthClientSchema);

export interface IOAuthAuthCode {
    code: string;
    userId: string;
    clientId: string;
    clientName: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: "S256";
    scope?: string;
    resource?: string;
    expiresAt: Date;
    createdAt?: Date;
}

export type IOAuthAuthCodeRecord = IOAuthAuthCode & { _id?: string };

export interface IOAuthAuthCodeDocument extends Document {
    _id: string;
    code: string;
    userId: string;
    clientId: string;
    clientName: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: "S256";
    scope?: string;
    resource?: string;
    expiresAt: Date;
    createdAt: Date;
}

const OAuthAuthCodeSchema = new Schema<IOAuthAuthCodeDocument>(
    {
        _id: { type: String, default: () => nanoid() },
        code: { type: String, required: true, unique: true, index: true },
        userId: { type: String, required: true, index: true },
        clientId: { type: String, required: true },
        clientName: { type: String, required: true },
        redirectUri: { type: String, required: true },
        codeChallenge: { type: String, required: true },
        codeChallengeMethod: { type: String, required: true, enum: ["S256"], default: "S256" },
        scope: { type: String },
        resource: { type: String },
        expiresAt: { type: Date, required: true, index: { expires: 0 } },
    },
    {
        timestamps: { createdAt: true, updatedAt: false },
        collection: "oauth_auth_codes",
    },
);

export const OAuthAuthCodeModel: mongoose.Model<IOAuthAuthCodeDocument> =
    (mongoose.models.OAuthAuthCode as mongoose.Model<IOAuthAuthCodeDocument>) ||
    mongoose.model<IOAuthAuthCodeDocument>("OAuthAuthCode", OAuthAuthCodeSchema);

// In-memory fallbacks when MongoDB is offline (e.g. unit tests)
const inMemoryClients = new Map<string, IOAuthClientRecord>();
const inMemoryAuthCodes = new Map<string, IOAuthAuthCodeRecord>();

function isDbReady(): boolean {
    return mongoose.connection.readyState === 1;
}

export function hashSecret(secret: string): string {
    return createHash("sha256").update(secret).digest("hex");
}

export function verifySecretHash(secret: string, expectedHash: string): boolean {
    const actualBuf = Buffer.from(hashSecret(secret), "utf8");
    const expectedBuf = Buffer.from(expectedHash, "utf8");
    if (actualBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(actualBuf, expectedBuf);
}

export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
    const computed = createHash("sha256").update(codeVerifier).digest("base64url");
    const actualBuf = Buffer.from(computed, "utf8");
    const expectedBuf = Buffer.from(codeChallenge, "utf8");
    if (actualBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(actualBuf, expectedBuf);
}

export interface CreateOAuthClientInput {
    clientName: string;
    redirectUris: string[];
    tokenEndpointAuthMethod?: OAuthTokenEndpointAuthMethod;
}

export interface CreatedOAuthClientResult {
    client: IOAuthClientRecord;
    clientSecret?: string;
}

export async function createOAuthClient(
    input: CreateOAuthClientInput,
): Promise<CreatedOAuthClientResult> {
    const clientId = `nymph_client_${nanoid(16)}`;
    const authMethod: OAuthTokenEndpointAuthMethod = input.tokenEndpointAuthMethod ?? "none";
    const clientSecret =
        authMethod === "client_secret_post" ? randomBytes(32).toString("base64url") : undefined;
    const clientSecretHash = clientSecret ? hashSecret(clientSecret) : undefined;
    const clientName = input.clientName.trim().slice(0, 120) || "MCP Client";

    if (!isDbReady()) {
        const now = new Date();
        const record: IOAuthClientRecord = {
            _id: nanoid(),
            clientId,
            clientSecretHash,
            clientName,
            redirectUris: input.redirectUris,
            grantTypes: ["authorization_code"],
            responseTypes: ["code"],
            tokenEndpointAuthMethod: authMethod,
            createdAt: now,
            updatedAt: now,
        };
        inMemoryClients.set(clientId, record);
        return { client: record, clientSecret };
    }

    const doc = new OAuthClientModel({
        _id: nanoid(),
        clientId,
        clientSecretHash,
        clientName,
        redirectUris: input.redirectUris,
        grantTypes: ["authorization_code"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: authMethod,
    });
    await doc.save();
    return {
        client: doc.toObject() as IOAuthClientRecord,
        clientSecret,
    };
}

export async function findOAuthClient(clientId: string): Promise<IOAuthClientRecord | null> {
    if (!clientId) return null;

    if (!isDbReady()) {
        return inMemoryClients.get(clientId) ?? null;
    }

    const doc = await OAuthClientModel.findOne({ clientId }).lean().exec();
    return doc as unknown as IOAuthClientRecord | null;
}

export interface CreateOAuthAuthCodeInput {
    userId: string;
    clientId: string;
    clientName: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: "S256";
    scope?: string;
    resource?: string;
    ttlSeconds?: number;
}

export async function createOAuthAuthCode(
    input: CreateOAuthAuthCodeInput,
): Promise<IOAuthAuthCodeRecord> {
    const code = randomBytes(32).toString("base64url");
    const ttlMs = (input.ttlSeconds ?? 300) * 1000;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);

    if (!isDbReady()) {
        const record: IOAuthAuthCodeRecord = {
            _id: nanoid(),
            code,
            userId: input.userId,
            clientId: input.clientId,
            clientName: input.clientName,
            redirectUri: input.redirectUri,
            codeChallenge: input.codeChallenge,
            codeChallengeMethod: input.codeChallengeMethod,
            scope: input.scope,
            resource: input.resource,
            expiresAt,
            createdAt: now,
        };
        inMemoryAuthCodes.set(code, record);
        return record;
    }

    const doc = new OAuthAuthCodeModel({
        _id: nanoid(),
        code,
        userId: input.userId,
        clientId: input.clientId,
        clientName: input.clientName,
        redirectUri: input.redirectUri,
        codeChallenge: input.codeChallenge,
        codeChallengeMethod: input.codeChallengeMethod,
        scope: input.scope,
        resource: input.resource,
        expiresAt,
    });
    await doc.save();
    return doc.toObject() as IOAuthAuthCodeRecord;
}

/**
 * Atomically retrieves and deletes an authorization code so it can only be used once.
 */
export async function consumeOAuthAuthCode(code: string): Promise<IOAuthAuthCodeRecord | null> {
    if (!code) return null;

    if (!isDbReady()) {
        const record = inMemoryAuthCodes.get(code);
        if (!record) return null;
        inMemoryAuthCodes.delete(code);
        if (record.expiresAt.getTime() <= Date.now()) {
            return null;
        }
        return record;
    }

    const doc = await OAuthAuthCodeModel.findOneAndDelete({
        code,
        expiresAt: { $gt: new Date() },
    })
        .lean()
        .exec();
    return doc as unknown as IOAuthAuthCodeRecord | null;
}
