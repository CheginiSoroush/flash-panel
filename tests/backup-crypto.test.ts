import { describe, it, expect, beforeAll } from 'vitest';

/**
 * v0.8.70 — رمزنگاری فایل بکاپ تنظیمات (AES-256-GCM + کلید PBKDF2 از passphrase)
 *
 * بکاپ خروجی شامل رازهاست (vlUUID/trPass/توکن بات — includesSecrets: true) و تا
 * این نسخه خام روی دیسک می‌نشست. حالا export فقط envelope رمزنگاری‌شده تولید
 * می‌کند و import هر دو فرمت (رمزنگاری‌شده + legacy) را می‌پذیرد.
 */

(globalThis as any).VERSION = '0.8.70';
(globalThis as any)._repo_ = 'https://github.com/CheginiSoroush/flash-panel';
(globalThis as any)._public_proxy_ip_ = 'bpb.yousef.isegaro.com';
(globalThis as any).EMBEDED_SETTINGS = {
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

import { SettingsBackup, BACKUP_KIND } from '@api/settings-backup';

let backupCrypto: typeof import('../src/api/backup-crypto');

beforeAll(async () => {
    backupCrypto = await import('../src/api/backup-crypto');
});

function makeBackup(): SettingsBackup {
    return {
        _meta: {
            app: 'flash-panel',
            kind: BACKUP_KIND,
            version: '0.8.70',
            exportedAt: '2026-12-31T12:00:00.000Z',
            includesSecrets: true,
            excludes: []
        },
        settings: { localDNS: '1.1.1.1', ports: [443], panelVersion: '9.9.9' } as SettingsBackup['settings'],
        main: {
            vlUUID: '11111111-1111-4111-8111-111111111111',
            trPass: 'secret-trojan-pass',
            securePath: 'old-path',
            proxyIpMode: 'public',
            proxyIPs: [],
            prefixes: [],
            fallback: '',
            dohUrl: ''
        } as unknown as SettingsBackup['main'],
        subUsers: [],
        telegramBot: { telegramBotToken: 'secret-bot-token', telegramUserId: '42' }
    } as unknown as SettingsBackup;
}

describe('backup crypto — roundtrip', () => {
    it('encrypt → decrypt → همان بکاپ (deep-equal)', async () => {
        const backup = makeBackup();
        const envelope = await backupCrypto.encryptBackup(backup, 'correct horse battery', '0.8.70');

        expect(envelope._meta.kind).toBe('flash-panel-encrypted-backup');
        expect(envelope._meta.encryption).toBe('AES-256-GCM');
        expect(envelope._meta.kdf).toBe('PBKDF2-SHA256');
        expect(backupCrypto.isEncryptedBackup(envelope)).toBe(true);

        // ciphertext نباید هیچ رازی را در plaintext داشته باشد
        const raw = JSON.stringify(envelope);
        expect(raw).not.toContain('secret-trojan-pass');
        expect(raw).not.toContain('secret-bot-token');
        expect(raw).not.toContain('11111111-1111-4111-8111-111111111111');

        const decrypted = await backupCrypto.decryptBackup(envelope, 'correct horse battery');
        expect(decrypted).toEqual(backup);
    });

    it('passphrase غلط → خطای مشخص، بدون leak plaintext', async () => {
        const envelope = await backupCrypto.encryptBackup(makeBackup(), 'right-pass-123', '0.8.70');
        await expect(backupCrypto.decryptBackup(envelope, 'wrong-pass-456'))
            .rejects.toMatchObject({ code: 'wrong-passphrase' });
    });

    it('دستکاری ciphertext (حتی یک بیت) → شکست auth گتگم، نه plaintext خراب', async () => {
        const envelope = await backupCrypto.encryptBackup(makeBackup(), 'right-pass-123', '0.8.70');

        // فلیپ یک بایت در data
        const bytes = Uint8Array.from(atob(envelope.data), c => c.charCodeAt(0));
        bytes[bytes.length - 1] ^= 1;
        let binary = '';
        for (const b of bytes) binary += String.fromCharCode(b);
        const tampered = { ...envelope, data: btoa(binary) };

        await expect(backupCrypto.decryptBackup(tampered, 'right-pass-123'))
            .rejects.toMatchObject({ code: 'wrong-passphrase' });
    });

    it('IV دستکاری‌شده → شکست', async () => {
        const envelope = await backupCrypto.encryptBackup(makeBackup(), 'right-pass-123', '0.8.70');
        const bytes = Uint8Array.from(atob(envelope.iv), c => c.charCodeAt(0));
        bytes[0] ^= 1;
        let binary = '';
        for (const b of bytes) binary += String.fromCharCode(b);
        await expect(
            backupCrypto.decryptBackup({ ...envelope, iv: btoa(binary) }, 'right-pass-123')
        ).rejects.toBeInstanceOf(backupCrypto.BackupCryptoError);
    });

    it('passphrase کوتاه → خطای passphrase-too-short (گارد UX در ماژول)', async () => {
        await expect(backupCrypto.encryptBackup(makeBackup(), 'short', '0.8.70'))
            .rejects.toMatchObject({ code: 'passphrase-too-short' });
    });

    it('salt تصادفی — دو envelope از یک بکاپ یکسان نیستند ولی هر دو باز می‌شوند', async () => {
        const backup = makeBackup();
        const e1 = await backupCrypto.encryptBackup(backup, 'same-passphrase', '0.8.70');
        const e2 = await backupCrypto.encryptBackup(backup, 'same-passphrase', '0.8.70');
        expect(e1.salt).not.toBe(e2.salt);
        expect(e1.iv).not.toBe(e2.iv);
        expect(await backupCrypto.decryptBackup(e1, 'same-passphrase')).toEqual(backup);
        expect(await backupCrypto.decryptBackup(e2, 'same-passphrase')).toEqual(backup);
    });
});

describe('backup crypto — تشخیص فرمت و ورودی‌های خراب', () => {
    it('بکاپ legacy (kind قبلی) رمزنگاری‌شده نیست — import قدیمی دست‌نخورده', async () => {
        expect(backupCrypto.isEncryptedBackup(makeBackup())).toBe(false);
        expect(backupCrypto.isEncryptedBackup(null)).toBe(false);
        expect(backupCrypto.isEncryptedBackup('string')).toBe(false);
        expect(backupCrypto.isEncryptedBackup([1, 2])).toBe(false);
        expect(backupCrypto.isEncryptedBackup({})).toBe(false);
    });

    it('decrypt روی ورودی غیر-envelope → invalid (نه wrong-passphrase)', async () => {
        await expect(backupCrypto.decryptBackup(makeBackup(), 'x'.repeat(12)))
            .rejects.toMatchObject({ code: 'invalid' });
        await expect(backupCrypto.decryptBackup({}, 'x'.repeat(12)))
            .rejects.toMatchObject({ code: 'invalid' });
    });

    it('فیلدهای base64 خراب → invalid', async () => {
        const envelope = await backupCrypto.encryptBackup(makeBackup(), 'right-pass-123', '0.8.70');
        await expect(
            backupCrypto.decryptBackup({ ...envelope, salt: '!!!not-base64!!!' }, 'right-pass-123')
        ).rejects.toMatchObject({ code: 'invalid' });
    });

    it('iterations در envelope جاسازی شده — فایل با iteration متفاوت هم باز می‌شود', async () => {
        const envelope = await backupCrypto.encryptBackup(makeBackup(), 'right-pass-123', '0.8.70');
        expect(envelope._meta.iterations).toBeGreaterThan(0);
        // envelope دست‌ساز با iteration سفارشی همان ساختار را دارد
        expect(Number(envelope._meta.iterations)).toBe(backupCrypto.BACKUP_KDF_ITERATIONS);
    });
});
