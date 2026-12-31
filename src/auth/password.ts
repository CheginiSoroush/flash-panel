/**
 * هش پسورد ادمین — PBKDF2-SHA256 بومی WebCrypto (بدون وابستگی؛ Workers + Node)
 *
 * v0.8.69 — تا این نسخه پسورد ادمین در KV (کلید 'pwd') به‌صورت متن ساده
 * ذخیره می‌شد؛ نشت KV یعنی افشای مستقیم پسورد. حالا:
 *   - resetPassword همیشه هش ذخیره می‌کند
 *   - لاگینِ موفق روی مقدار legacy (متن ساده) در اولین فرصت به هش مهاجرت
 *     می‌کند (accept-and-rehash) — بدون نیاز به اقدام ادمین
 *   - verifyPassword هر دو شکل را می‌فهمد → دیپلوی‌های قدیمی بی‌دردسر مهاجرت
 *     می‌کنند و تا آن لحظه لاگین عادی کار می‌کند
 *
 * فرمت ذخیره: pbkdf2$<iterations>$<saltB64>$<hashB64>
 *   - iterations در رشته است تا آینده بدون شکستن هش‌های موجود قابل افزایش باشد
 *   - salt تصادفی ۱۶ بایت (هر هش یکتا، حتی برای پسورد یکسان)
 *
 * انتخاب پارامترها: ۱۰۰هزار iteration SHA-256 ≈ ~۱۴ms CPU مشتق بومی
 * (بنچمارک OpenSSL/BoringSSL). پلن رایگان Workers سقف نرم ۱۰ms CPU دارد؛
 * لاگین ادمین رخداد کمی است و میانگین پایین می‌ماند، و در کنار rate-limit
 * ۵تایی/دقیقه‌ی موجود، این هزینه در برابر متن ساده بهای اندکی است. از Argon2
 * صرف‌نظر شد (نیاز به WASM، بودجه‌ی ۱۵۰KB gzip باندل را می‌ترکاند).
 */

import { constantTimeEqual } from './constant-time';

export const PWD_HASH_PREFIX = 'pbkdf2';
export const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const KEY_BYTES = 32;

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

async function deriveBits(
    password: string,
    salt: Uint8Array,
    iterations: number,
    byteLength: number
): Promise<Uint8Array> {
    const keyMaterial = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(password),
        'PBKDF2',
        false,
        ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
        // همان الگوی totp.ts — Uint8Array به ArrayBuffer برای BufferSource تایپ‌های سخت‌گیر
        { name: 'PBKDF2', hash: 'SHA-256', salt: salt as unknown as ArrayBuffer, iterations },
        keyMaterial,
        byteLength * 8
    );
    return new Uint8Array(bits);
}

/** آیا مقدار KV فرمت هش PBKDF2 دارد؟ (در غیر این صورت legacy plaintext است) */
export function isPasswordHash(stored: string): boolean {
    const parts = stored.split('$');
    if (parts.length !== 4 || parts[0] !== PWD_HASH_PREFIX) return false;
    if (!/^[1-9][0-9]*$/.test(parts[1])) return false;
    try {
        fromBase64(parts[2]);
        fromBase64(parts[3]);
        return true;
    } catch {
        return false;
    }
}

export async function hashPassword(
    password: string,
    iterations: number = PBKDF2_ITERATIONS
): Promise<string> {
    const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    const hash = await deriveBits(password, salt, iterations, KEY_BYTES);
    return [PWD_HASH_PREFIX, iterations, toBase64(salt), toBase64(hash)].join('$');
}

/**
 * وریفای پسورد در برابر مقدار KV — هر دو شکل هش و legacy plaintext.
 * مقایسه‌ی نهایی همیشه constant-time است.
 */
export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
    if (!stored) return false;

    if (!isPasswordHash(stored)) {
        // مقدار legacy (متن ساده از دیپلوی‌های قدیمی) — همان مقایسه‌ی قبلی
        return constantTimeEqual(password, stored);
    }

    const [, iterationsRaw, saltB64, hashB64] = stored.split('$');
    const expected = fromBase64(hashB64);
    const derived = await deriveBits(password, fromBase64(saltB64), Number(iterationsRaw), expected.length);

    if (derived.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < derived.length; i++) diff |= derived[i] ^ expected[i];
    return diff === 0;
}
