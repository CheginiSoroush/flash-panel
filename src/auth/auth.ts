import { HttpStatus, respond } from '@common';
import { signJwt, verifyJwt } from './jwt';
import { getGlobals } from '@settings';
import { verifyTotp } from './totp';
import { hashPassword, verifyPassword, isPasswordHash } from './password';

// ---------- کش‌های سطح isolate ----------

// v0.8.27 — کش secretKey با TTL کوتاه (نه «یک‌بار در عمر isolate»): چرخش کلید در
// resetPassword باید در isolateهای دیگر هم ظرف ~۳۰ ثانیه دیده شود تا ابطال سشن
// سراسری معنا پیدا کند. شکست خواندن KV = کشِ کهنه (stale-on-error) — بهتر از
// logout کردن ناخواسته‌ی همه در حین قطعی KV. هزینه‌ی مسیر داغ: یک خواندن KV در
// هر ۳۰ ثانیه برای هر isolate (قبلاً یک‌بار در عمر isolate).
let cachedSecretKey: string | null = null;
let secretKeyLoadedAt = 0;
const SECRET_KEY_CACHE_TTL = 30_000;

async function getSecretKey(env: Env): Promise<string | null> {
    if (Date.now() - secretKeyLoadedAt < SECRET_KEY_CACHE_TTL) {
        return cachedSecretKey;
    }
    try {
        cachedSecretKey = await env.kv.get('secretKey');
        secretKeyLoadedAt = Date.now();
        return cachedSecretKey;
    } catch {
        // v0.8.58 — همان stale-on-error الگوی getPwd: قطعی گذرای KV نباید مسیر را
        // استثنای هندل‌نشده کند؛ کش گرم همان مقداری است که این ایزولیت چند ثانیه پیش
        // سرو می‌کرد. کش سرد → بالا پرتاب — نکته‌ی حیاتی: caller لاگین روی null
        // «کلید در KV نیست» را با «کلید تازه بساز و بنویس» اشتباه می‌گرفت؛ یعنی یک
        // لغزش گذرای خواندن (با نوشتن سالم — دو مسیر مستقل‌اند) secretKey سراسری را
        // بازتولید و جایگزین می‌کرد = ابطال بی‌صدای همه‌ی سشن‌ها — دقیقاً همان بلایی
        // که stale-on-error (کامنت v0.8.27 بالا) قول داده بود نمی‌دهد. لاگین ۵۰۳ صریح
        // می‌دهد و authenticate fail-closed می‌ماند.
        if (cachedSecretKey === null) throw new Error('kv unavailable (secretKey)');
        secretKeyLoadedAt = Date.now();
        return cachedSecretKey;
    }
}

function setSecretKeyCache(key: string | null): void {
    cachedSecretKey = key;
    secretKeyLoadedAt = key !== null ? Date.now() : 0;
}

// pwd ممکنه تغییر کنه (resetPassword) — TTL کوتاه + invalidation محلی فوری
let cachedPwd: string | null = null;
let pwdLoadedAt = 0;
const PWD_CACHE_TTL = 5_000;

export async function getPwd(env: Env): Promise<string | null> {
    if (Date.now() - pwdLoadedAt < PWD_CACHE_TTL) {
        return cachedPwd;
    }
    try {
        cachedPwd = await env.kv.get('pwd');
        pwdLoadedAt = Date.now();
        return cachedPwd;
    } catch {
        // v0.8.37 — همان stale-on-error الگوی getSecretKey: قطعی گذرای KV نباید
        // لاگین/ریست را استثنای هندل‌نشده کند؛ کش گرم همان مقداری است که این
        // ایزولیت چند ثانیه پیش سرو می‌کرد. کش سرد → بالا پرتاب (فراخوان 503 صریح
        // می‌دهد و rate-limit را آلوده نمی‌کند). مهر زمان تازه می‌شود تا KV مرده
        // در هر درخواست هم زده نشود.
        if (cachedPwd === null) throw new Error('kv unavailable (pwd)');
        pwdLoadedAt = Date.now();
        return cachedPwd;
    }
}

// ---------- محدودکننده نرخ لاگین (per-IP: حافظه سریع + شمارش سراسری KV) ----------
// v0.8.14/15: شمارنده‌ی حافظه فقط برای isolate خودش معنا دارد — در تولید، CF درخواست‌های
// یک IP را بین چند isolate پخش می‌کند و سقف ۵تایی عملاً per-isolate اعمال می‌شد.
// لایه‌ی دوم (سراسری): شمارنده‌ی strikeها در KV + مارکر بلاک — مستقل از isolate؛
// بعد از مارکر، درخواست‌ها با 429 قبل از هر نوشتن برمی‌گردند → سقف نوشتن KV محفوظ.

const LOGIN_ATTEMPTS_LIMIT = 5;
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_BLOCK_TTL = 900;   // ثانیه — مارکر بلاک سراسری ۱۵دقیقه‌ای (سقف نوشتن KV را کنترل می‌کند)
const LOGIN_FAILS_TTL = 60;    // ثانیه — شمارنده‌ی سراسری خطاها (هم‌پنجره‌ی memory)
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

function loginBlockKey(ip: string): string {
    return `loginBlock:${ip}`;
}

function loginFailsKey(ip: string): string {
    return `loginFails:${ip}`;
}

async function isRateLimited(ip: string, env: Env): Promise<boolean> {
    // مسیر سریع — حافظه‌ی isolate (صفر KV)
    const entry = loginAttempts.get(ip);
    if (entry && Date.now() <= entry.resetAt && entry.count >= LOGIN_ATTEMPTS_LIMIT) return true;
    // قاطع سراسری — مارکر KV (failure-safe: خرابی KV → fail-open مثل بقیه‌ی پنل)
    try {
        return (await env.kv.get(loginBlockKey(ip))) === '1';
    } catch {
        return false;
    }
}

async function recordFailedLogin(ip: string, env: Env): Promise<void> {
    const now = Date.now();
    const entry = loginAttempts.get(ip);

    if (!entry || now > entry.resetAt) {
        loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    } else {
        entry.count++;
    }

    // پاکسازی دوره‌ای — جلوگیری از رشد بی‌نهایت Map
    if (loginAttempts.size > 1000) {
        for (const [key, e] of loginAttempts) {
            if (now > e.resetAt) loginAttempts.delete(key);
        }
    }

    // شمارش سراسری strikeها — مستقل از isolate (هر خطا ۱ نوشتن تا بلاک؛
    // بعد از مارکر، مسیر 429 قبل از اینجا برمی‌گردد → نوشتن متوقف می‌شود.
    // سقف بدترین حالت: ~۶ نوشتن در هر پنجره‌ی بلاک ۱۵دقیقه‌ای ≈ ۵۷۶/روز — زیر سقف رایگان)
    try {
        const failsKey = loginFailsKey(ip);
        const n = Number((await env.kv.get(failsKey)) ?? 0);
        if (!Number.isFinite(n) || n + 1 >= LOGIN_ATTEMPTS_LIMIT) {
            await env.kv.put(loginBlockKey(ip), '1', { expirationTtl: LOGIN_BLOCK_TTL });
            await env.kv.delete(failsKey);
        } else {
            await env.kv.put(failsKey, String(n + 1), { expirationTtl: LOGIN_FAILS_TTL });
        }
    } catch {
        // سقف/خرابی KV — لایه‌ی memory همچنان همین isolate را محافظت می‌کند
    }
}

// ---------- مقایسه constant-time ----------
// (پیاده‌سازی به ./constant-time منتقل شد — password.ts هم همان را استفاده می‌کند)

export function logout(): Response {
    return respond(true, HttpStatus.OK, 'Successfully logged out!', null, {
        'Set-Cookie': 'jwtToken=; Path=/; Secure; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
        'Content-Type': 'text/plain'
    });
}

export async function generateJWTToken(request: Request, env: Env): Promise<Response> {
    if (request.method !== 'POST') {
        return respond(false, HttpStatus.METHOD_NOT_ALLOWED, 'Method not allowed.');
    }

    let data: any;
    try {
        data = await request.json();
    } catch {
        return respond(false, HttpStatus.BAD_REQUEST, 'Invalid request body.');
    }

    // محدودسازی brute-force — ۵ تلاش ناموفق در دقیقه برای هر IP
    const clientIP = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (await isRateLimited(clientIP, env)) {
        return respond(false, 429 as unknown as HttpStatus, 'Too many attempts. Try again later.');
    }

    const username = typeof data.username === 'string' ? data.username.toLowerCase() : '';
    const password = typeof data.password === 'string' ? data.password : '';
    const { accEmail } = getGlobals();

    // v0.8.37 — خطای خواندن KV زیرساخت است نه اعتبارنامه‌ی غلط: 503 تمیز بدون
    // recordFailedLogin (سهمیه‌ی rate-limit فقط برای تلاش‌های واقعی اشغال می‌شود)
    let savedPass: string | null;
    try {
        savedPass = await getPwd(env);
    } catch {
        return respond(false, HttpStatus.SERVICE_UNAVAILABLE, 'Service temporarily unavailable. Try again shortly.');
    }

    // بدون پسورد ست‌شده نمی‌شه لاگین کرد (رفتار قبلی حفظ شده)
    // v0.8.69 — وریفای از مسیر هش PBKDF2؛ مقدار legacy (متن ساده) هم هنوز
    // پذیرفته می‌شود تا دیپلوی‌های قدیمی بی‌دردسر مهاجرت کنند
    if (!savedPass || username !== accEmail || !(await verifyPassword(password, savedPass))) {
        await recordFailedLogin(clientIP, env);
        return respond(false, HttpStatus.UNAUTHORIZED, 'Wrong Credentials.');
    }

    // v0.8.69 — مهاجرت شفاف (accept-and-rehash): پسورد درست تأیید شد و هنوز
    // متن ساده است → همین حالا هش شود. مهاجرت فرصت‌طلبانه است: شکست نوشتن
    // (قطعی گذرای KV) لاگین را خراب نمی‌کند — دفعه‌ی بعد دوباره تلاش می‌شود.
    if (!isPasswordHash(savedPass)) {
        try {
            const hashed = await hashPassword(password);
            await env.kv.put('pwd', hashed);
            // قرارداد کش — همان resetPassword: کش بلافاصله مقدار تازه را می‌بیند
            cachedPwd = hashed;
            pwdLoadedAt = Date.now();
        } catch {
            // بدون آلودگی مسیر لاگین — migration در لاگین بعدی تکرار می‌شود
        }
    }

    // ---------- ورود دومرحله‌ای TOTP (بعد از تأیید پسورد) ----------
    // خطای TOTP هم در سهمیه‌ی rate-limit محاسبه می‌شه (همان ۵ تلاش در دقیقه)
    if (await isTotpEnabled(env)) {
        // v0.8.37 — خواندن‌های TOTP هم محافظت‌شده‌اند (خطای KV → 503؛ نوشتن
        // totpLastUsed عمداً fail-closed می‌ماند تا replay-guard ضعیف نشود)
        let totpSecret: string | null;
        let lastUsedRaw: string | null;
        try {
            totpSecret = await env.kv.get('totpSecret');
            lastUsedRaw = await env.kv.get('totpLastUsed');
        } catch {
            return respond(false, HttpStatus.SERVICE_UNAVAILABLE, 'Service temporarily unavailable. Try again shortly.');
        }
        const code = typeof data.totp === 'string' ? data.totp : '';

        if (!totpSecret || !code) {
            await recordFailedLogin(clientIP, env);
            return respond(false, HttpStatus.UNAUTHORIZED, '2FA verification code required.');
        }

        const { ok, counter } = await verifyTotp(totpSecret, code);

        // جلوگیری از replay — یک کد فقط یک‌بار مصرف می‌شه (بهترین تلاش روی KV نهایی‌المنطقه)
        const lastUsed = lastUsedRaw ? Number(lastUsedRaw) : 0;

        if (!ok || counter === null || counter <= lastUsed) {
            await recordFailedLogin(clientIP, env);
            return respond(false, HttpStatus.UNAUTHORIZED, 'Invalid 2FA code.');
        }

        await env.kv.put('totpLastUsed', String(counter));
    }

    // v0.8.58 — خطای خواندن secretKey دیگر «کلید وجود ندارد» تفسیر نمی‌شود:
    // ۵۰۳ صریح به‌جای بازتولید مخرب کلید سراسری (هم‌الگوی getPwd در بالا)
    let secretKey: string | null;
    try {
        secretKey = await getSecretKey(env);
    } catch {
        return respond(false, HttpStatus.SERVICE_UNAVAILABLE, 'Service temporarily unavailable. Try again shortly.');
    }
    if (!secretKey) {
        secretKey = generateSecretKey();
        await env.kv.put('secretKey', secretKey);
        setSecretKeyCache(secretKey);
    }

    // v0.8.16 — JWT مینیمال HS256 با WebCrypto (jose حذف شد)
    const { accID } = getGlobals();
    const jwtToken = await signJwt({ id: accID }, secretKey, 24 * 60 * 60);

    // لاگین موفق — شمارنده IP پاک بشه
    loginAttempts.delete(clientIP);

    return respond(true, HttpStatus.OK, 'Successfully generated Auth token', null, {
        'Set-Cookie': `jwtToken=${jwtToken}; Path=/; HttpOnly; Secure; Max-Age=${24 * 60 * 60}; SameSite=Strict`,
        'Content-Type': 'text/plain',
    });
}

// ---------- وضعیت TOTP (تغییر نادر — TTL کش می‌تونه بلند باشه) ----------

let cachedTotpEnabled = false;
let totpLoadedAt = 0;
const TOTP_CACHE_TTL = 15_000;

export async function isTotpEnabled(env: Env): Promise<boolean> {
    if (Date.now() - totpLoadedAt < TOTP_CACHE_TTL) {
        return cachedTotpEnabled;
    }

    try {
        cachedTotpEnabled = (await env.kv.get('totpEnabled')) === 'true';
    } catch {
        // v0.8.47 — fail-closed روی کش سرد: خطای خواندن KV نباید «TOTP خاموش»
        // تفسیر شود (وگرنه فاکتور دوم دقیقاً هنگام ناپایداری زیرساخت بی‌صدا باز
        // می‌شود — همان استدلال v0.8.37 برای getPwd که اینجا ناقص اعمال شده بود).
        // کش سرد (هیچ مقدار شناخته‌ای نداریم) → فرض فعال؛ جریان لاگین ادامه
        // می‌دهد و به خواندن totpSecret می‌رسد — اگر KV هنوز مرده باشد همان‌جا
        // 503 تمیز می‌گیرد، اگر ناپایداری رفع شده باشد وریفای عادی انجام می‌شود.
        if (totpLoadedAt === 0) {
            cachedTotpEnabled = true;
            totpLoadedAt = Date.now();
            return true;
        }
        // v0.8.37 — stale-on-error: آخرین مقدار معتبر بماند؛ تیک بعدی دوباره می‌خواند
    }
    totpLoadedAt = Date.now();
    return cachedTotpEnabled;
}

// invalidation محلی بعد از enable/disable در همان isolate
export function invalidateTotpCache(enabled: boolean): void {
    cachedTotpEnabled = enabled;
    totpLoadedAt = Date.now();
}

function generateSecretKey(): string {
    const array = new Uint8Array(32);
    crypto.getRandomValues(array);

    return Array.from(array, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function authenticate(request: Request, env: Env): Promise<boolean> {
    try {
        const secretKey = await getSecretKey(env);
        if (!secretKey) {
            return false;
        }

        const cookie = request.headers.get('Cookie')?.match(/(^|;\s*)jwtToken=([^;]*)/);
        const token = cookie ? cookie[2] : null;
        if (!token) {
            return false;
        }

        // v0.8.16 — وریفای HS256 بومی (معادل jwtVerify — منقضی/دستکاری‌شده → false)
        return (await verifyJwt(token, secretKey)) !== null;
    } catch (error) {
        return false;
    }
}

export async function resetPassword(request: Request, env: Env): Promise<Response> {
    if (request.method !== 'POST') {
        return respond(false, HttpStatus.METHOD_NOT_ALLOWED, 'Method not allowed.');
    }

    let data: any;
    try {
        data = await request.json();
    } catch {
        return respond(false, HttpStatus.BAD_REQUEST, 'Invalid request body.');
    }

    const auth = await authenticate(request, env);

    // v0.8.37 — خطای خواندن هرگز نباید شبیه «پسوردی ست نشده» تفسیر شود (وگرنه
    // مسیر setup بدون احراز باز می‌شود) — fail-closed با 503 صریح
    let oldPwd: string | null;
    try {
        oldPwd = await getPwd(env);
    } catch {
        return respond(false, HttpStatus.SERVICE_UNAVAILABLE, 'Service temporarily unavailable. Try again shortly.');
    }

    if (oldPwd && !auth) {
        return respond(false, HttpStatus.UNAUTHORIZED, 'Unauthorized.');
    }

    const { accEmail } = getGlobals();

    if (!auth && !data.username) {
        return respond(false, HttpStatus.BAD_REQUEST, 'Missing username.');
    }

    if (data.username && data.username !== accEmail) {
        return respond(false, HttpStatus.BAD_REQUEST, 'Wrong username.');
    }

    const newPassword = typeof data.password === 'string' ? data.password : '';
    if (!newPassword) {
        return respond(false, HttpStatus.BAD_REQUEST, 'Missing password.');
    }

    // v0.8.69 — «پسورد جدید = قدیمی» از مسیر وریفای (oldPwd ممکن است هش یا
    // legacy plaintext باشد؛ هر دو پوشش داده می‌شوند)
    if (oldPwd && (await verifyPassword(newPassword, oldPwd))) {
        return respond(false, HttpStatus.BAD_REQUEST, 'Please enter a new Password.');
    }

    // v0.8.69 — پسورد از این به بعد همیشه هش‌شده ذخیره می‌شود (PBKDF2-SHA256)
    const newPasswordHash = await hashPassword(newPassword);
    await env.kv.put('pwd', newPasswordHash);

    // کش pwd فوری به‌روز بشه (بقیه isolate ها حداکثر ۵ ثانیه بعد)
    cachedPwd = newPasswordHash;
    pwdLoadedAt = Date.now();

    // v0.8.27 — چرخش secretKey: تمام JWTهای امضاشده با کلید قبلی بلافاصله
    // بی‌اعتبار می‌شوند؛ سشن دزدیده‌شده از تغییر پسورد جان سالم نمی‌برد
    // (قبلاً تا ۲۴ ساعت معتبر می‌ماند). فقط در مسیر «تغییر واقعی» — setup
    // اولیه سشنی برای ابطال ندارد. پاسخ همین endpoint کوکی را هم پاک می‌کند.
    if (oldPwd) {
        const rotatedKey = generateSecretKey();
        await env.kv.put('secretKey', rotatedKey);
        setSecretKeyCache(rotatedKey);
    }

    return respond(true, HttpStatus.OK, 'Successfully logged in!', null, {
        'Set-Cookie': 'jwtToken=; Path=/; Secure; SameSite=Strict; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
        'Content-Type': 'text/plain',
    });
}
// هویت‌سنجی سطح isolate برای تست‌ها — همه‌ی کش‌های ماژول صفر می‌شوند
export function _resetAuthStateForTest(): void {
    cachedSecretKey = null;
    secretKeyLoadedAt = 0;
    cachedPwd = null;
    pwdLoadedAt = 0;
    cachedTotpEnabled = false;
    totpLoadedAt = 0;
    loginAttempts.clear();
}
