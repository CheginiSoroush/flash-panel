import { describe, it, expect, beforeAll } from 'vitest';

/**
 * v0.8.69 — هش پسورد ادمین (PBKDF2-SHA256 بومی WebCrypto)
 *
 * تا این نسخه پسورد در KV به‌صورت متن ساده بود؛ حالا resetPassword همیشه هش
 * ذخیره می‌کند و لاگینِ موفق روی مقدار legacy در اولین فرصت مهاجرت می‌کند
 * (accept-and-rehash) — بدون شکستن لاگین دیپلوی‌های قدیمی.
 */

const MOCK_EMBEDED = {
    accID: 'test-account-id',
    accEmail: 'admin@example.com',
    apiToken: 'api-token',
    vlUUID: 'b831381d-6324-4d53-ad4f-8cda48b30811',
    trPass: 'trojan-pass',
    securePath: 'sp',
    proxyIpMode: 'public',
    proxyIPs: [] as string[],
    prefixes: [] as string[],
    mainDomain: 'example.com',
    fallback: '',
    dohUrl: ''
};

(globalThis as any).EMBEDED_SETTINGS = MOCK_EMBEDED;
(globalThis as any).VERSION = '0.8.69';
(globalThis as any)._repo_ = 'https://github.com/CheginiSoroush/flash-panel';
(globalThis as any)._public_proxy_ip_ = 'bpb.yousef.isegaro.com';

function createKvMock(seed: Record<string, string> = {}) {
    const store = new Map<string, string>(Object.entries(seed));
    const kv = {
        async get(key: string) {
            return store.get(key) ?? null;
        },
        async put(key: string, value: string) {
            store.set(key, value);
        },
        async delete(key: string) {
            store.delete(key);
        }
    } as unknown as KVNamespace;
    return { kv, store };
}

function loginRequest(body: unknown, ip: string): Request {
    return new Request('https://example.com/sp/login/authenticate', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'CF-Connecting-IP': ip
        },
        body: JSON.stringify(body)
    });
}

let ipCounter = 0;
const nextIp = () => `10.9.${Math.floor(++ipCounter / 250)}.${ipCounter % 250 + 1}`;

describe('password hashing — ماژول خالص', () => {
    let password: typeof import('../src/auth/password');

    beforeAll(async () => {
        const settings = await import('../src/settings/settings');
        settings.init(
            new Request('https://example.com/sp/login/authenticate'),
            { kv: createKvMock().kv } as Env
        );
        password = await import('../src/auth/password');
    });

    it('هش فرمت pbkdf2$iterations$salt$hash دارد و وریفای roundtrip می‌شود', async () => {
        const hash = await password.hashPassword('correct-pass');

        expect(hash.startsWith('pbkdf2$100000$')).toBe(true);
        expect(hash.split('$')).toHaveLength(4);
        expect(password.isPasswordHash(hash)).toBe(true);
        expect(await password.verifyPassword('correct-pass', hash)).toBe(true);
    });

    it('پسورد غلط روی هش رد می‌شود', async () => {
        const hash = await password.hashPassword('correct-pass');
        expect(await password.verifyPassword('wrong-pass', hash)).toBe(false);
    });

    it('salt تصادفی — دو هشِ پسورد یکسان یکسان نیستند ولی هر دو وریفای می‌شوند', async () => {
        const h1 = await password.hashPassword('same-pass');
        const h2 = await password.hashPassword('same-pass');
        expect(h1).not.toBe(h2);
        expect(await password.verifyPassword('same-pass', h1)).toBe(true);
        expect(await password.verifyPassword('same-pass', h2)).toBe(true);
    });

    it('مقدار legacy (متن ساده) پذیرفته می‌شود — همان مقایسه‌ی constant-time قبلی', async () => {
        expect(await password.verifyPassword('correct-pass', 'correct-pass')).toBe(true);
        expect(await password.verifyPassword('wrong-pass', 'correct-pass')).toBe(false);
        expect(password.isPasswordHash('correct-pass')).toBe(false);
    });

    it('stored=null → false؛ فرمت خراب هش‌مانند → false (نه throw)', async () => {
        expect(await password.verifyPassword('x', null)).toBe(false);
        expect(await password.verifyPassword('x', 'pbkdf2$100000$!!!$???')).toBe(false);
        expect(password.isPasswordHash('pbkdf2$100000$!!!$???')).toBe(false);
        // پسورد واقعی که اتفاقی شبیه فرمت هش است — parse سخت‌گیر آن را رد می‌کند
        expect(password.isPasswordHash('pbkdf2$abc$salt$hash')).toBe(false);
    });

    it('iterations در فرمت جاسازی شده — وریفای از همان می‌خواند (آیندهٔ افزایش بدون شکستن)', async () => {
        const hash = await password.hashPassword('correct-pass', 777);
        expect(hash.startsWith('pbkdf2$777$')).toBe(true);
        expect(await password.verifyPassword('correct-pass', hash)).toBe(true);
    });
});

describe('password hashing — جریان لاگین و reset (auth.ts)', () => {
    let auth: typeof import('../src/auth/auth');

    beforeAll(async () => {
        auth = (await import('../src/auth/auth')) as any;
    });

    it('resetPassword هش ذخیره می‌کند؛ پسورد جدید کار می‌کند و قدیمی رد می‌شود', async () => {
        auth._resetAuthStateForTest();
        const { kv, store } = createKvMock({ pwd: 'old-plaintext' });
        const env = { kv } as Env;
        auth.invalidateTotpCache(false);

        // setup مهاجرت — لاگین با legacy → KV حالا هش دارد
        const login1 = await auth.generateJWTToken(loginRequest({
            username: 'admin@example.com', password: 'old-plaintext'
        }, nextIp()), env);
        expect(login1.status).toBe(200);
        expect(store.get('pwd')!.startsWith('pbkdf2$')).toBe(true);

        // reset با auth → پسورد جدید هم هش ذخیره می‌شود
        const token = (login1.headers.get('Set-Cookie') || '').match(/jwtToken=([^;]*)/)![1];
        const changed = await auth.resetPassword(new Request('https://example.com/sp/panel/reset-password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `jwtToken=${token}` },
            body: JSON.stringify({ password: 'brand-new-pass' })
        }), env);
        expect(changed.status).toBe(200);
        expect(store.get('pwd')!.startsWith('pbkdf2$')).toBe(true);
        expect(store.get('pwd')!.includes('brand-new-pass')).toBe(false);

        // پسورد قدیمی رد، جدید قبول — هر دو از مسیر هش
        auth._resetAuthStateForTest();
        const withOld = await auth.generateJWTToken(loginRequest({
            username: 'admin@example.com', password: 'old-plaintext'
        }, nextIp()), env);
        expect(withOld.status).toBe(401);

        const withNew = await auth.generateJWTToken(loginRequest({
            username: 'admin@example.com', password: 'brand-new-pass'
        }, nextIp()), env);
        expect(withNew.status).toBe(200);
    });

    it('لاگین موفق روی plaintext مهاجرت می‌کند؛ لاگین دوم (روی هش) هم موفق است', async () => {
        auth._resetAuthStateForTest();
        const { kv, store } = createKvMock({ pwd: 'legacy-pass' });
        const env = { kv } as Env;
        auth.invalidateTotpCache(false);

        const first = await auth.generateJWTToken(loginRequest({
            username: 'admin@example.com', password: 'legacy-pass'
        }, nextIp()), env);
        expect(first.status).toBe(200);
        const migrated = store.get('pwd')!;
        expect(migrated.startsWith('pbkdf2$')).toBe(true);

        // isolate تازه — این بار وریفای از روی هش
        auth._resetAuthStateForTest();
        const second = await auth.generateJWTToken(loginRequest({
            username: 'admin@example.com', password: 'legacy-pass'
        }, nextIp()), env);
        expect(second.status).toBe(200);
        // و دیگر migrate نمی‌کند — مقدار همان هش قبلی است
        expect(store.get('pwd')).toBe(migrated);
    });

    it('لاگین ناموفق روی plaintext مهاجرت نمی‌کند — KV دست‌نخورده می‌ماند', async () => {
        auth._resetAuthStateForTest();
        const { kv, store } = createKvMock({ pwd: 'legacy-pass' });
        const env = { kv } as Env;
        auth.invalidateTotpCache(false);

        const bad = await auth.generateJWTToken(loginRequest({
            username: 'admin@example.com', password: 'wrong-pass'
        }, nextIp()), env);
        expect(bad.status).toBe(401);
        expect(store.get('pwd')).toBe('legacy-pass');
    });

    it('شکست نوشتن مهاجرت (قطعی KV) لاگین را خراب نمی‌کند — fail-open', async () => {
        auth._resetAuthStateForTest();
        const { kv, store } = createKvMock({ pwd: 'legacy-pass' });
        const env = {
            kv: {
                ...kv,
                // فقط نوشتن 'pwd' قطع است (مهاجرت) — بقیه‌ی نوشتن‌ها (secretKey و …) سالم
                put: async (key: string, value: string) => {
                    if (key === 'pwd') throw new Error('kv write outage');
                    return (kv as unknown as { put: (k: string, v: string) => Promise<void> }).put(key, value);
                }
            } as unknown as KVNamespace
        } as Env;
        auth.invalidateTotpCache(false);

        const res = await auth.generateJWTToken(loginRequest({
            username: 'admin@example.com', password: 'legacy-pass'
        }, nextIp()), env);
        expect(res.status).toBe(200);
        // مهاجرت انجام نشد — plaintext ماند (دفعه‌ی بعد دوباره)
        expect(store.get('pwd')).toBe('legacy-pass');
    });

    it('resetPassword پسوردِ «همان قبلی» را رد می‌کند — روی مقدار هش‌شده هم', async () => {
        auth._resetAuthStateForTest();
        const { kv } = createKvMock({ pwd: 'first-pass' });
        const env = { kv } as Env;
        auth.invalidateTotpCache(false);

        // مهاجرت اولیه + لاگین برای توکن
        const login = await auth.generateJWTToken(loginRequest({
            username: 'admin@example.com', password: 'first-pass'
        }, nextIp()), env);
        const token = (login.headers.get('Set-Cookie') || '').match(/jwtToken=([^;]*)/)![1];

        // پسورد جدید همان قبلی → رد (الان oldPwd هش است و وریفای از مسیر PBKDF2)
        const same = await auth.resetPassword(new Request('https://example.com/sp/panel/reset-password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `jwtToken=${token}` },
            body: JSON.stringify({ password: 'first-pass' })
        }), env);
        expect(same.status).toBe(400);
    });
});
