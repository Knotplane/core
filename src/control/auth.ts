import {
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);
const keyLength = 64;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = (await scrypt(password, salt, keyLength)) as Buffer;
  return `scrypt$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const [kind, encodedSalt, encodedHash] = stored.split("$");
  if (kind !== "scrypt" || !encodedSalt || !encodedHash) return false;
  try {
    const actual = (await scrypt(
      password,
      Buffer.from(encodedSalt, "base64url"),
      keyLength,
    )) as Buffer;
    const expected = Buffer.from(encodedHash, "base64url");
    return (
      expected.length === actual.length && timingSafeEqual(expected, actual)
    );
  } catch {
    return false;
  }
}

export function parseCookies(
  header: string | undefined,
): Record<string, string> {
  if (!header) return {};
  const cookies: Record<string, string> = {};
  for (const pair of header.split(";")) {
    const separator = pair.indexOf("=");
    if (separator > 0)
      cookies[pair.slice(0, separator).trim()] = decodeURIComponent(
        pair.slice(separator + 1).trim(),
      );
  }
  return cookies;
}

export function sessionCookie(sessionId: string, secure: boolean): string {
  return `kp_session=${encodeURIComponent(sessionId)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200${secure ? "; Secure" : ""}`;
}

export function expireSessionCookie(secure = false): string {
  return `kp_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}

/** A short-lived, HttpOnly binding for a discoverable WebAuthn ceremony. */
export function passkeyChallengeCookie(
  challengeId: string,
  browserToken: string,
  secure: boolean,
): string {
  return `kp_passkey_challenge=${encodeURIComponent(`${challengeId}.${browserToken}`)}; Path=/api/v1/passkeys/authentication; HttpOnly; SameSite=Strict; Max-Age=300${secure ? "; Secure" : ""}`;
}

export function expirePasskeyChallengeCookie(secure = false): string {
  return `kp_passkey_challenge=; Path=/api/v1/passkeys/authentication; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}

/** Bootstrap ceremonies must not overwrite sign-in challenges. */
export function setupPasskeyCookie(challengeId: string, browserToken: string, secure: boolean): string {
  return `kp_setup_passkey=${challengeId}.${browserToken}; Path=/api/v1/setup/passkey; HttpOnly; SameSite=Strict; Max-Age=300${secure ? "; Secure" : ""}`;
}

export function expireSetupPasskeyCookie(secure: boolean): string {
  return `kp_setup_passkey=; Path=/api/v1/setup/passkey; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}
