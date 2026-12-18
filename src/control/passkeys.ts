import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { isoUint8Array } from "@simplewebauthn/server/helpers";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Store } from "./store.ts";

const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_PASSKEYS = 50;
const credentialIdPattern = /^[A-Za-z0-9_-]{16,2048}$/;
const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,79}$/;

export interface PasskeyConfig {
  rpID: string;
  origin: string;
  rpName: string;
}

export interface RegistrationOptions {
  options: Record<string, unknown>;
}

export interface AuthenticationOptions {
  options: Record<string, unknown>;
  challengeId: string;
  browserToken: string;
}

type StoredPasskey = {
  id: string;
  user_id: string;
  credential_id: string;
  public_key: string;
  counter: number;
  transports_json: string | null;
};

type Challenge = {
  id: string;
  purpose: "registration" | "authentication";
  user_id: string | null;
  session_id: string | null;
  browser_token: string | null;
  challenge: string;
};

/**
 * Reads a deliberately explicit WebAuthn RP configuration. In local-only
 * development a loopback default is safe; non-loopback deployments must set
 * both origin and RP ID rather than deriving either from request headers.
 */
export function passkeyConfigFromEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): PasskeyConfig | null {
  const configuredOrigin = environment.KNOTPLANE_WEBAUTHN_ORIGIN?.trim();
  const configuredRpId = environment.KNOTPLANE_WEBAUTHN_RP_ID?.trim();
  if (Boolean(configuredOrigin) !== Boolean(configuredRpId)) {
    throw new Error("KNOTPLANE_WEBAUTHN_ORIGIN and KNOTPLANE_WEBAUTHN_RP_ID must be set together");
  }
  let origin = configuredOrigin;
  let rpID = configuredRpId;
  if (!origin) {
    const host = environment.HOST ?? "127.0.0.1";
    if (host !== "127.0.0.1" && host !== "localhost") return null;
    const port = environment.PORT ?? "4310";
    if (!/^\d{1,5}$/.test(port)) throw new Error("PORT is invalid for WebAuthn");
    origin = `http://${host}:${port}`;
    rpID = host;
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new Error("KNOTPLANE_WEBAUTHN_ORIGIN must be an absolute origin");
  }
  if (url.origin !== origin || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("KNOTPLANE_WEBAUTHN_ORIGIN must not include a path, query, or credentials");
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) {
    throw new Error("KNOTPLANE_WEBAUTHN_ORIGIN must use HTTPS outside loopback");
  }
  if (!/^[a-z0-9.-]+$/i.test(rpID!) || rpID!.startsWith(".") || rpID!.endsWith(".")) {
    throw new Error("KNOTPLANE_WEBAUTHN_RP_ID is invalid");
  }
  if (url.hostname !== rpID && !url.hostname.endsWith(`.${rpID}`)) {
    throw new Error("KNOTPLANE_WEBAUTHN_RP_ID must match the configured origin host");
  }
  return { rpID: rpID!, origin: url.origin, rpName: environment.KNOTPLANE_WEBAUTHN_RP_NAME?.trim() || "Knotplane" };
}

export class PasskeyError extends Error {}

export class PasskeyManager {
  readonly store: Store;
  readonly config: PasskeyConfig;

  constructor(store: Store, config: PasskeyConfig) {
    this.store = store;
    this.config = config;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS passkeys (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL, credential_id TEXT NOT NULL UNIQUE, public_key TEXT NOT NULL,
        counter INTEGER NOT NULL, transports_json TEXT, backup_eligible INTEGER NOT NULL,
        backed_up INTEGER NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS passkeys_user_created ON passkeys(user_id, created_at);
      CREATE TABLE IF NOT EXISTS passkey_challenges (
        id TEXT PRIMARY KEY, purpose TEXT NOT NULL CHECK(purpose IN ('registration','authentication')),
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE, session_id TEXT,
        browser_token TEXT, challenge TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS passkey_challenges_expiry ON passkey_challenges(expires_at);
    `);
  }

  list(userId: string): { id: string; name: string; createdAt: number; lastUsedAt: number | null }[] {
    return this.store.db.prepare("SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at").all(userId)
      .map((row) => {
        const item = row as { id: string; name: string; created_at: number; last_used_at: number | null };
        return { id: item.id, name: item.name, createdAt: item.created_at, lastUsedAt: item.last_used_at };
      });
  }

  async registrationOptions(userId: string, sessionId: string, requestedName: unknown): Promise<RegistrationOptions> {
    this.cleanup();
    if (this.list(userId).length >= MAX_PASSKEYS) throw new PasskeyError("Passkey limit reached");
    const name = this.name(requestedName);
    const existing = this.store.db.prepare("SELECT credential_id, transports_json FROM passkeys WHERE user_id = ?").all(userId) as { credential_id: string; transports_json: string | null }[];
    const options = await this.createRegistrationOptions(userId, existing);
    this.createChallenge("registration", options.challenge, userId, sessionId, null);
    // Name is intentionally kept only in the request and must be repeated on verify.
    void name;
    return { options: options as unknown as Record<string, unknown> };
  }

  async verifyRegistration(userId: string, sessionId: string, response: unknown, requestedName: unknown): Promise<void> {
    const name = this.name(requestedName);
    const challenge = this.consumeChallenge("registration", userId, sessionId, null);
    try {
      const info = await this.verifiedRegistration(challenge.challenge, response);
      this.insertPasskey(userId, name, info);
    } catch (failure) {
      if (failure instanceof PasskeyError) throw failure;
      throw new PasskeyError("Passkey registration failed");
    }
  }

  async setupRegistrationOptions(setupToken: string): Promise<AuthenticationOptions> {
    this.cleanup();
    // The provisional owner ID is the WebAuthn user handle. It becomes a
    // database user only after the first credential has been verified.
    const ownerId = randomUUID();
    const browserToken = randomBytes(32).toString("base64url");
    const options = await this.createRegistrationOptions(ownerId, []);
    this.createChallenge("registration", options.challenge, null, this.setupBinding(setupToken), browserToken, ownerId);
    return { options: options as unknown as Record<string, unknown>, challengeId: ownerId, browserToken };
  }

  async verifySetupRegistration(setupToken: string, challengeBinding: string | undefined, response: unknown) {
    const [ownerId, browserToken] = (challengeBinding ?? "").split(".", 2);
    if (!ownerId || !browserToken || !/^[0-9a-f-]{36}$/.test(ownerId) || !credentialIdPattern.test(browserToken)) {
      throw new PasskeyError("Passkey ceremony expired or invalid");
    }
    const challenge = this.consumeChallenge("registration", null, this.setupBinding(setupToken), { id: ownerId, token: browserToken });
    const info = await this.verifiedRegistration(challenge.challenge, response);
    // The caller saves this within the same transaction as owner creation.
    return { ownerId, save: () => this.insertPasskey(ownerId, "Passkey", info) };
  }

  private setupBinding(setupToken: string): string {
    return `setup:${createHash("sha256").update(setupToken).digest("base64url")}`;
  }

  private createRegistrationOptions(userId: string, existing: { credential_id: string; transports_json: string | null }[]) {
    return generateRegistrationOptions({
      rpName: this.config.rpName, rpID: this.config.rpID,
      userID: isoUint8Array.fromUTF8String(userId), userName: "owner", userDisplayName: "Knotplane owner",
      timeout: 60_000, attestationType: "none",
      excludeCredentials: existing.map((key) => ({ id: key.credential_id, transports: parseTransports(key.transports_json) })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      supportedAlgorithmIDs: [-7, -257],
    });
  }

  private async verifiedRegistration(challenge: string, response: unknown) {
    const verification = await verifyRegistrationResponse({
      response: response as never, expectedChallenge: challenge,
      expectedOrigin: this.config.origin, expectedRPID: this.config.rpID,
      requireUserVerification: true, supportedAlgorithmIDs: [-7, -257],
    });
    if (!verification.verified || !verification.registrationInfo) throw new PasskeyError("Passkey registration failed");
    const info = verification.registrationInfo;
    if (!credentialIdPattern.test(info.credential.id) || info.credential.publicKey.length < 16 || info.credential.publicKey.length > 8192) {
      throw new PasskeyError("Passkey registration failed");
    }
    return info;
  }

  private insertPasskey(userId: string, name: string, info: NonNullable<Awaited<ReturnType<typeof verifyRegistrationResponse>>["registrationInfo"]>): void {
    this.store.db.prepare("INSERT INTO passkeys(id, user_id, name, credential_id, public_key, counter, transports_json, backup_eligible, backed_up, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)")
      .run(randomUUID(), userId, name, info.credential.id, Buffer.from(info.credential.publicKey).toString("base64url"), info.credential.counter, JSON.stringify(info.credential.transports ?? []), info.credentialDeviceType === "multiDevice" ? 1 : 0, info.credentialBackedUp ? 1 : 0, Date.now());
  }

  async authenticationOptions(): Promise<AuthenticationOptions> {
    this.cleanup();
    if (!this.store.db.prepare("SELECT 1 FROM passkeys LIMIT 1").get()) throw new PasskeyError("No passkeys are registered");
    const options = await generateAuthenticationOptions({ rpID: this.config.rpID, timeout: 60_000, userVerification: "required" });
    const challengeId = randomUUID();
    const browserToken = randomBytes(32).toString("base64url");
    this.createChallenge("authentication", options.challenge, null, null, browserToken, challengeId);
    return { options: options as unknown as Record<string, unknown>, challengeId, browserToken };
  }

  async verifyAuthentication(challengeBinding: string | undefined, response: unknown): Promise<string> {
    const [challengeId, browserToken] = (challengeBinding ?? "").split(".", 2);
    if (!challengeId || !browserToken || !credentialIdPattern.test(challengeId) || !credentialIdPattern.test(browserToken)) throw new PasskeyError("Passkey authentication failed");
    const challenge = this.consumeChallenge("authentication", null, null, { id: challengeId, token: browserToken });
    const responseId = response && typeof response === "object" ? (response as { id?: unknown }).id : undefined;
    if (typeof responseId !== "string" || !credentialIdPattern.test(responseId)) throw new PasskeyError("Passkey authentication failed");
    const key = this.store.db.prepare("SELECT id, user_id, credential_id, public_key, counter, transports_json FROM passkeys WHERE credential_id = ?").get(responseId) as StoredPasskey | undefined;
    if (!key) throw new PasskeyError("Passkey authentication failed");
    try {
      const verification = await verifyAuthenticationResponse({
        response: response as never, expectedChallenge: challenge.challenge, expectedOrigin: this.config.origin,
        expectedRPID: this.config.rpID, requireUserVerification: true,
        credential: { id: key.credential_id, publicKey: new Uint8Array(Buffer.from(key.public_key, "base64url")), counter: key.counter, transports: parseTransports(key.transports_json) },
      });
      if (!verification.verified || !verification.authenticationInfo.userVerified) throw new PasskeyError("Passkey authentication failed");
      const next = verification.authenticationInfo.newCounter;
      // Synced passkeys are allowed to report zero; non-zero counters must advance.
      if (key.counter !== 0 && next !== 0 && next <= key.counter) throw new PasskeyError("Passkey authentication failed");
      // Do not mint a session if a concurrent login advanced this counter or an
      // owner revoked the credential while the signature was being verified.
      if (this.store.db.prepare("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ? AND counter = ?").run(next, Date.now(), key.id, key.counter).changes !== 1) {
        throw new PasskeyError("Passkey authentication failed");
      }
      return key.user_id;
    } catch (failure) {
      if (failure instanceof PasskeyError) throw failure;
      throw new PasskeyError("Passkey authentication failed");
    }
  }

  revoke(userId: string, passkeyId: string): boolean {
    if (!/^[0-9a-f-]{36}$/i.test(passkeyId)) return false;
    return this.store.db.prepare("DELETE FROM passkeys WHERE id = ? AND user_id = ?").run(passkeyId, userId).changes === 1;
  }

  private name(value: unknown): string {
    if (value === undefined || value === null || value === "") return "Passkey";
    if (typeof value !== "string" || !namePattern.test(value.trim())) throw new PasskeyError("Passkey name is invalid");
    return value.trim();
  }
  private cleanup(): void { this.store.db.prepare("DELETE FROM passkey_challenges WHERE expires_at <= ?").run(Date.now()); }
  private createChallenge(purpose: Challenge["purpose"], challenge: string, userId: string | null, sessionId: string | null, browserToken: string | null, id = randomUUID()): void {
    this.store.db.prepare("INSERT INTO passkey_challenges(id, purpose, user_id, session_id, browser_token, challenge, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, purpose, userId, sessionId, browserToken, challenge, Date.now() + CHALLENGE_TTL_MS, Date.now());
  }
  private consumeChallenge(purpose: Challenge["purpose"], userId: string | null, sessionId: string | null, browser: { id: string; token: string } | null): Challenge {
    this.cleanup();
    let row: Challenge | undefined;
    if (browser) {
      row = this.store.db.prepare("SELECT id, purpose, user_id, session_id, browser_token, challenge FROM passkey_challenges WHERE id = ? AND purpose = ? AND expires_at > ?").get(browser.id, purpose, Date.now()) as Challenge | undefined;
      const expected = row?.browser_token;
      if (!expected || expected.length !== browser.token.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(browser.token))) row = undefined;
    } else row = this.store.db.prepare("SELECT id, purpose, user_id, session_id, browser_token, challenge FROM passkey_challenges WHERE purpose = ? AND user_id IS ? AND session_id IS ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1").get(purpose, userId, sessionId, Date.now()) as Challenge | undefined;
    if (!row || row.purpose !== purpose || row.user_id !== userId || row.session_id !== sessionId) throw new PasskeyError("Passkey ceremony expired or invalid");
    if (this.store.db.prepare("DELETE FROM passkey_challenges WHERE id = ?").run(row.id).changes !== 1) throw new PasskeyError("Passkey ceremony expired or invalid");
    return row;
  }
}

function parseTransports(value: string | null): string[] | undefined {
  if (!value) return undefined;
  try { const parsed = JSON.parse(value); return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : undefined; } catch { return undefined; }
}
