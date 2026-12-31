/**
 * رمزنگاری فایل بکاپ تنظیمات — AES-256-GCM با کلید PBKDF2 از passphrase کاربر
 *
 * v0.8.70 — بکاپ خروجی (settings-backup.ts) شامل رازهاست: vlUUID، trPass و
 * توکن بات تلگرام (`includesSecrets: true`). تا این نسخه فایل روی دیسک
 * رمزنگاری‌نشده ذخیره می‌شد؛ حالا export فقط با passphrase رمزنگاری می‌شود و
 * import همان envelope را باز می‌کند. فایل‌های بکاپ legacy (رمزنگاری‌نشده)
 * همچنان import می‌شوند — مهاجرت بدون شکستن بکاپ‌های موجود.
 *
 * طراحی:
 *   - کلید: PBKDF2-SHA256 (passphrase, salt ۱۶ بایت, ۱۰۰هزار iteration) → ۲۵۶ بیت
 *     (همان انتخاب پارامترهای src/auth/password.ts — بنچمارک ~۱۴ms مشتق بومی)
 *   - رمز: AES-256-GCM با IV تصادفی ۱۲ بایت — دستکاری/پسورد غلط = شکست auth
 *     (تغییر حتی یک بیت از ciphertext یا tag خطای مشخص می‌دهد، نه plaintext خراب)
 *   - envelope: `_meta` شامل پارامترها (kdf/iterations/version) تا فرمت
 *     خودتوصیف‌کننده باشد و پارامترها بعداً بدون شکستن فایل‌های موجود تغییر کنند
 *
 * ماژول خالص و بدون وابستگی — فقط WebCrypto بومی (Workers + Node ≥18).
 */

import { BACKUP_APP, SettingsBackup } from '@api/settings-backup';

export const ENCRYPTED_BACKUP_KIND = 'flash-panel-encrypted-backup';
export const BACKUP_ENCRYPTION = 'AES-256-GCM';
export const BACKUP_KDF = 'PBKDF2-SHA256';
export const BACKUP_KDF_ITERATIONS = 100_000;

/** حداقل طول passphrase — گارد UX، نه مرز امنیتی (کاربر باید passphrase قوی انتخاب کند) */
export const MIN_PASSPHRASE_LENGTH = 8;

const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BYTES = 32;

export interface EncryptedBackupEnvelope {
    _meta: {
        app: string;
        kind: string;
        encryption: string;
        kdf: string;
        iterations: number;
        version: string;
        encryptedAt: string;
    };
    /** base64 — نمک PBKDF2 */
    salt: string;
    /** base64 — IV مخصوص AES-GCM */
    iv: string;
    /** base64 — ciphertext + tag GCM از JSON بکاپ */
    data: string;
}

export type BackupCryptoErrorCode = 'passphrase-too-short' | 'invalid' | 'wrong-passphrase';

export class BackupCryptoError extends Error {
    constructor(public readonly code: BackupCryptoErrorCode) {
        super(
            code === 'passphrase-too-short'
                ? `Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`
                : code === 'wrong-passphrase'
                    ? 'Wrong passphrase or corrupted backup file.'
                    : 'Invalid encrypted backup file.'
        );
        this.name = 'BackupCryptoError';
    }
}

function toBase64(bytes: Uint8Array): string {
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

async function deriveAesKeyWith(
    passphrase: string,
    salt: Uint8Array,
    iterations: number
): Promise<CryptoKey> {
    const keyMaterial = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(passphrase),
        'PBKDF2',
        false,
        ['deriveKey']
    );
    return crypto.subtle.deriveKey(
        {
            name: 'PBKDF2',
            hash: 'SHA-256',
            // همان الگوی totp.ts — Uint8Array به ArrayBuffer برای BufferSource تایپ‌های سخت‌گیر
            salt: salt as unknown as ArrayBuffer,
            iterations
        },
        keyMaterial,
        { name: 'AES-GCM', length: KEY_BYTES * 8 },
        false,
        ['encrypt', 'decrypt']
    );
}

/** آیا این فایل envelope رمزنگاری‌شده است؟ (بکاپ legacy فرمت دیگری دارد) */
export function isEncryptedBackup(raw: unknown): boolean {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const meta = (raw as Record<string, unknown>)._meta;
    if (!meta || typeof meta !== 'object') return false;
    return (meta as Record<string, unknown>).kind === ENCRYPTED_BACKUP_KIND;
}

export async function encryptBackup(
    backup: SettingsBackup,
    passphrase: string,
    version: string,
    now: Date = new Date()
): Promise<EncryptedBackupEnvelope> {
    if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
        throw new BackupCryptoError('passphrase-too-short');
    }

    const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const key = await deriveAesKeyWith(passphrase, salt, BACKUP_KDF_ITERATIONS);

    const plaintext = new TextEncoder().encode(JSON.stringify(backup));
    const encrypted = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: iv as unknown as ArrayBuffer },
        key,
        plaintext
    );

    return {
        _meta: {
            app: BACKUP_APP,
            kind: ENCRYPTED_BACKUP_KIND,
            encryption: BACKUP_ENCRYPTION,
            kdf: BACKUP_KDF,
            iterations: BACKUP_KDF_ITERATIONS,
            version,
            encryptedAt: now.toISOString()
        },
        salt: toBase64(salt),
        iv: toBase64(iv),
        data: toBase64(new Uint8Array(encrypted))
    };
}

export async function decryptBackup(
    raw: unknown,
    passphrase: string
): Promise<SettingsBackup> {
    if (!isEncryptedBackup(raw)) {
        throw new BackupCryptoError('invalid');
    }

    const envelope = raw as EncryptedBackupEnvelope;
    let salt: Uint8Array;
    let iv: Uint8Array;
    let data: Uint8Array;
    try {
        salt = fromBase64(envelope.salt);
        iv = fromBase64(envelope.iv);
        data = fromBase64(envelope.data);
    } catch {
        throw new BackupCryptoError('invalid');
    }

    if (!salt.length || iv.length !== IV_BYTES || !data.length) {
        throw new BackupCryptoError('invalid');
    }

    // پارامترها از خود فایل خوانده می‌شوند — فایل‌های با iteration متفاوت هم باز می‌شوند
    const iterations = Number(envelope._meta.iterations);
    if (!Number.isFinite(iterations) || iterations < 1) {
        throw new BackupCryptoError('invalid');
    }

    const key = await deriveAesKeyWith(passphrase, salt, iterations);

    let decrypted: ArrayBuffer;
    try {
        decrypted = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: iv as unknown as ArrayBuffer },
            key,
            data as unknown as ArrayBuffer
        );
    } catch {
        // شکست auth در GCM: پسورد غلط یا فایل دستکاری‌شده — هر دو یک خطا؛
        // از افشای «کدام‌یک» هم پرهیز می‌شود
        throw new BackupCryptoError('wrong-passphrase');
    }

    let backup: SettingsBackup;
    try {
        backup = JSON.parse(new TextDecoder().decode(decrypted));
    } catch {
        throw new BackupCryptoError('invalid');
    }
    return backup;
}
