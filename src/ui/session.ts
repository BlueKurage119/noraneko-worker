import { createHash, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE_NAME = 'nrk_session';
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const LOGIN_FAILURE_DELAY_MS = 1000;

const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

interface SessionEntry {
  readonly hashBytes: Buffer;
  expiresAt: number;
}

export type SessionAuthResult =
  | { readonly ok: true; readonly sessionRef: string; readonly tokenHashHex: string }
  | { readonly ok: false };

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Cookie ヘッダーから `nrk_session` の値を抽出する。
 * 重複や形式不正があれば null を返す。
 */
function extractSessionToken(cookieHeader: string | string[] | undefined): string | null {
  if (cookieHeader === undefined) {
    return null;
  }
  const combined = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader;
  if (combined.trim() === '') {
    return null;
  }

  let found: string | null = null;
  let count = 0;

  for (const rawPart of combined.split(';')) {
    const part = rawPart.trim();
    if (part === '') {
      continue;
    }
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      if (part === SESSION_COOKIE_NAME) {
        return null;
      }
      continue;
    }
    const name = part.slice(0, eqIndex).trim();
    if (name !== SESSION_COOKIE_NAME) {
      continue;
    }
    count += 1;
    if (count > 1) {
      return null;
    }
    const value = part.slice(eqIndex + 1).trim();
    if (!SESSION_TOKEN_PATTERN.test(value)) {
      return null;
    }
    found = value;
  }

  return found;
}

/**
 * 合言葉の照合と Cookie ベースのセッションを管理する。
 * 生の合言葉と Cookie 値は保持せず、SHA-256 ハッシュのみをメモリーに置く。
 */
export class SessionManager {
  readonly #passphraseHash: Buffer;
  readonly #now: () => number;
  readonly #randomBytes: (size: number) => Uint8Array;
  readonly #sessions = new Map<string, SessionEntry>();

  constructor(options: {
    passphrase: string;
    now: () => number;
    randomBytes: (size: number) => Uint8Array;
  }) {
    this.#passphraseHash = sha256Buffer(options.passphrase);
    this.#now = options.now;
    this.#randomBytes = options.randomBytes;
  }

  /**
   * 合言葉を UTF-8 の SHA-256 にして定数時間で照合する。
   */
  verifyPassphrase(candidate: string): boolean {
    const candidateHash = sha256Buffer(candidate);
    return timingSafeEqual(this.#passphraseHash, candidateHash);
  }

  /**
   * Cookie ヘッダーのセッションを照合し、有効なら期限を延長して返す。
   * タイミング漏洩を避けるため全件を比較し、期限切れは比較後に破棄する。
   */
  authenticateCookie(cookieHeader: string | string[] | undefined): SessionAuthResult {
    const token = extractSessionToken(cookieHeader);
    if (token === null) {
      return { ok: false };
    }

    const candidateHash = sha256Buffer(token);
    const currentNow = this.#now();
    let matchedKey: string | null = null;
    const expiredKeys: string[] = [];

    for (const [hashHex, entry] of this.#sessions) {
      const same = timingSafeEqual(entry.hashBytes, candidateHash);
      const expired = currentNow >= entry.expiresAt;
      if (expired) {
        expiredKeys.push(hashHex);
      }
      if (same && !expired) {
        matchedKey = hashHex;
      }
    }

    for (const key of expiredKeys) {
      this.#sessions.delete(key);
    }

    if (matchedKey === null) {
      return { ok: false };
    }

    const entry = this.#sessions.get(matchedKey);
    if (entry !== undefined) {
      entry.expiresAt = currentNow + SESSION_TTL_MS;
    }

    return {
      ok: true,
      sessionRef: matchedKey.slice(0, 16),
      tokenHashHex: matchedKey,
    };
  }

  /**
   * 新しいセッションを発行し、Set-Cookie ヘッダー値を返す。
   * 既存の有効なセッションが付いている場合は旧セッションを削除する。
   */
  issueSession(existingCookieHeader: string | string[] | undefined): {
    readonly setCookieHeader: string;
    readonly sessionRef: string;
  } {
    const existing = this.authenticateCookie(existingCookieHeader);
    const bytes = this.#randomBytes(32);
    if (bytes.byteLength !== 32) {
      throw new Error('乱数生成器が 32 バイトを返しませんでした');
    }

    const token = Buffer.from(bytes).toString('base64url');
    const hashBytes = sha256Buffer(token);
    const hashHex = hashBytes.toString('hex');
    const currentNow = this.#now();

    for (const [key, entry] of this.#sessions) {
      if (currentNow >= entry.expiresAt) {
        this.#sessions.delete(key);
      }
    }

    if (existing.ok) {
      this.#sessions.delete(existing.tokenHashHex);
    }

    this.#sessions.set(hashHex, {
      hashBytes,
      expiresAt: currentNow + SESSION_TTL_MS,
    });

    return {
      setCookieHeader: `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/`,
      sessionRef: hashHex.slice(0, 16),
    };
  }

  /**
   * 指定されたセッションを削除し、Cookie 失効用の Set-Cookie ヘッダー値を返す。
   */
  revokeSession(tokenHashHex: string): string {
    this.#sessions.delete(tokenHashHex);
    return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
  }

  /**
   * すべてのセッションを破棄する。
   */
  clearAll(): void {
    this.#sessions.clear();
  }
}
