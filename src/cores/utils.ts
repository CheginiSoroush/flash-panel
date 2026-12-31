import { getGlobals, getSettings } from '@settings';
import { base64DecodeUtf8, safeError } from '@common';
import { UpstreamProxy } from '#types/settings';
import type { Fingerprint } from '#types/xray';

interface DnsResult {
    ipv4: string[];
    ipv6: string[];
}

export interface GeoAsset {
    rule: boolean;
    type: string;
    geosite: string;
    geoip?: string;
    geositeURL?: string;
    geoipURL?: string;
    dns?: string;
    format?: string;
}

// ---------- روتینگ تلگرام ----------
// لیست‌های صریح (بدون وابستگی به فایل geo) — حتی اگر دانلود rule-set ها شکست
// بخورد یا کلاینت فایل geo قدیمی داشته باشد، ترافیک تلگرام همیشه از تونل
// رد می‌شود و هرگز مسیر مستقیم (direct) نمی‌رود. ترتیب قوانین در هر کور
// قبل از قوانین block/bypass است تا bypass های کاربر تلگرام را خنثی نکنند.

export const TELEGRAM_DOMAINS = [
    't.me',
    'telegram.me',
    'telegram.org',
    'telegram.dog',
    'telegram.space',
    'telesco.pe',
    'tg.dev',
    'cdn-telegram.org'
];

/** رنج‌های رسمی دیتاسنترهای تلگرام (TG: AS62041 / AS59930 / AS44907) */
export const TELEGRAM_IPS = [
    '91.105.192.0/23',
    '91.108.4.0/22',
    '91.108.8.0/22',
    '91.108.12.0/22',
    '91.108.16.0/22',
    '91.108.20.0/22',
    '91.108.56.0/22',
    '149.154.160.0/20',
    '2001:67c:4e8::/48',
    '2001:b28:f23c::/48',
    '2001:b28:f23d::/48',
    '2001:b28:f23f::/48',
    '2a0a:f280:203::/48'
];

// ---------- کش DNS سطح isolate ----------
// هر resolveDNS قبلاً یک رفت‌وبرگشت DoH کامل بود؛ در مسیر اتصال (حالت prefix)
// و در تولید اشتراک (getConfigAddresses) یعنی تأخیر ۲۰–۸۰ms اضافه به‌ازای هر
// اتصال/درخواست. کش با TTL واقعی رکورد + ادغام درخواست‌های همزمان (in-flight)
// + «پاسخ کهنه در خطا» (اگر DoH موقتاً شکست خورد، آخرین پاسخ سالم برگردد —
// اتصال هرگز به‌خاطر کش نمی‌میرد) + سقف ورودی LRU-سبک برای حافظه.

interface DnsCacheEntry {
    expires: number;
    stale: DnsResult;
}

const dnsCache = new Map<string, DnsCacheEntry>();
const dnsInFlight = new Map<string, Promise<DnsResult>>();

const DNS_TTL_DEFAULT_MS = 5 * 60_000;   // وقتی رکورد TTL ندارد
const DNS_TTL_MAX_MS = 30 * 60_000;      // سقف TTL رکورد
const DNS_CACHE_MAX_ENTRIES = 100;       // سقف ورودی‌های کش (LRU-سبک)

/** پاک‌سازی کش DNS — فقط برای تست‌ها */
export function clearDnsCache(): void {
    dnsCache.clear();
    dnsInFlight.clear();
}

function dnsCacheKey(domain: string, onlyIPv4: boolean): string {
    return onlyIPv4 ? `${domain}|v4` : `${domain}|v46`;
}

function dnsStore(key: string, result: DnsResult, ttlSeconds: number): void {
    const ttlMs = Math.min(Math.max(ttlSeconds * 1000, DNS_TTL_DEFAULT_MS), DNS_TTL_MAX_MS);

    // LRU-سبک: اگر سقف پر شد، قدیمی‌ترین (اولین Map) حذف می‌شود
    if (!dnsCache.has(key) && dnsCache.size >= DNS_CACHE_MAX_ENTRIES) {
        const oldest = dnsCache.keys().next().value;
        if (oldest !== undefined) dnsCache.delete(oldest);
    }

    // درج مجدد برای تازگی LRU
    dnsCache.delete(key);
    dnsCache.set(key, { expires: Date.now() + ttlMs, stale: result });
}

export async function resolveDNS(domain: string, onlyIPv4 = false): Promise<DnsResult> {
    const key = dnsCacheKey(domain, onlyIPv4);
    const now = Date.now();

    const cached = dnsCache.get(key);
    if (cached) {
        if (cached.expires > now) {
            // تازه‌سازی LRU — ورودی‌های پرتکرار حذف نمی‌شوند
            dnsCache.delete(key);
            dnsCache.set(key, cached);
            return cached.stale;
        }
        // منقضی — از همین لحظه «کهنه‌ی قابل‌بازگشت در خطا» است ولی دوباره resolve می‌کنیم
    }

    // ادغام درخواست‌های همزمان — یک DoH برای N فراخوان موازی
    let pending = dnsInFlight.get(key);
    if (!pending) {
        pending = doResolveDNS(domain, onlyIPv4)
            .then(({ result, ttl }) => {
                dnsInFlight.delete(key);
                dnsStore(key, result, ttl);
                return result;
            })
            .catch((error) => {
                dnsInFlight.delete(key);
                // stale-on-error — پاسخ کهنه بهتر از قطع اتصال است
                if (cached) return cached.stale;
                throw error;
            });
        dnsInFlight.set(key, pending);
    }

    return pending;
}

// ---------- سقف زمانی fetchهای DoH (v0.8.44) ----------
// resolveDNS در دو مسیر حساس مصرف می‌شود: تولید بدنه‌ی ساب (getConfigAddresses)
// و mutatorهای داخل صف نوشتن KV (getDnsParams هنگام تغییر remoteDNS).
// fetch بدون timeout یعنی یک DoHِ آویزان:
//   • مسیر ساب → درخواست ساب آویزان می‌ماند (کلاس «کند/بدون پاسخ»)
//   • صف نوشتن → writeChain برای همیشه روی همان await می‌ماند؛ همه‌ی writeهای
//     بعدی همان isolate (پنل/tuner/ربات/heal/مهاجرت) مرده‌اند.
// اصل مستند healRemoteDnsHost — «صف نوشتن نباید روی شبکه‌ی DNS بایستد» — فقط
// وقتی برقرار است که خودِ شبکه سقف زمانی داشته باشد. stale-on-error از قبل
// در resolveDNS هست؛ این سقف فقط باعث می‌شود «خطا» به‌موقع برسد.
const DNS_FETCH_TIMEOUT_MS = 5_000;
let dnsFetchTimeoutMs = DNS_FETCH_TIMEOUT_MS;

/** فقط برای تست‌ها — سقف زمانی DoH را کوچک کند */
export function _setDnsFetchTimeoutForTest(ms: number): void {
    dnsFetchTimeoutMs = ms;
}

async function doResolveDNS(domain: string, onlyIPv4: boolean): Promise<{ result: DnsResult; ttl: number }> {
    const dohBaseURL = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}`;
    const dohURLs = {
        ipv4: `${dohBaseURL}&type=A`,
        ipv6: `${dohBaseURL}&type=AAAA`,
    };

    try {
        // A و AAAA موازی — قبلاً متوالی بود و بدترین‌حالتِ سرد، دو برابرِ سقف زمانی
        // روی مسیر ساب/صف نوشتن می‌گذاشت؛ هر دو جواب برای نتیجه لازم‌اند.
        const [v4, v6] = await Promise.all([
            fetchDNSRecordsWithTTL(dohURLs.ipv4, 1),
            onlyIPv4
                ? { records: [] as string[], ttl: DNS_TTL_DEFAULT_MS / 1000 }
                : fetchDNSRecordsWithTTL(dohURLs.ipv6, 28)
        ]);
        return {
            result: { ipv4: v4.records, ipv6: v6.records },
            ttl: Math.min(v4.ttl, v6.ttl),
        };
    } catch (error) {
        throw new Error(`Error resolving DNS for ${domain}: ${safeError(error)}`);
    }
}

export async function fetchDNSRecords(url: string, recordType: number): Promise<string[]> {
    const { records } = await fetchDNSRecordsWithTTL(url, recordType);
    return records;
}

async function fetchDNSRecordsWithTTL(url: string, recordType: number): Promise<{ records: string[]; ttl: number }> {
    // AbortController + setTimeout (به‌جای AbortSignal.timeout) — سازگاری گسترده‌تر و قابل‌تست با هُک بالا
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), dnsFetchTimeoutMs);
    try {
        const response = await fetch(url, { headers: { accept: 'application/dns-json' }, signal: controller.signal });
        const data: any = await response.json();

        if (!data.Answer) return { records: [], ttl: DNS_TTL_DEFAULT_MS / 1000 };

        let minTtl = Number.POSITIVE_INFINITY;
        const records = data.Answer
            .filter((record: any) => record.type === recordType)
            .map((record: any) => {
                if (typeof record.TTL === 'number' && record.TTL < minTtl) minTtl = record.TTL;
                return record.data;
            });

        return {
            records,
            ttl: Number.isFinite(minTtl) ? minTtl : DNS_TTL_DEFAULT_MS / 1000,
        };

    } catch (error) {
        throw new Error(`Failed to fetch DNS records from ${url}: ${safeError(error)}`);
    } finally {
        clearTimeout(timer);
    }
}

export function getProtocols() {
    const { protocols } = getSettings();
    return protocols.split(',');
}

export async function getConfigAddresses(domain: string, isFragment: boolean): Promise<string[]> {
    const { enableIPv6, customCdnAddrs, cleanIPs, cleanIPsFirst } = getSettings();
    const { ipv4, ipv6 } = await resolveDNS(domain, !enableIPv6);

    // نرمال‌سازی جواب DoH (v0.8.41): رزالور ترتیب رکوردها را تضمین نمی‌کند (round-robin
    // داخل TTL). بدون این، همان «مجموعه» با ترتیب چرخان → بدنه‌ی متفاوت با ETag ثابت
    // → همان ناسازگاری 304/کشی که v0.8.31 برای اکانت‌های WARP بسته بود. مرتب‌سازی +
    // حذف تکرار بدنه را تابعِ صرفِ «مجموعه‌ی رکوردها» می‌کند — برای ETag و subBodyCache.
    const v4 = [...new Set(ipv4)].sort();
    const v6 = [...new Set(ipv6)].sort();

    // cleanIPsFirst: در مناطق ۴۰۳ (workers.dev بلاک)، آدرس تمیز باید اولین
    // گزینه‌ی اتصال باشد — ترتیب آدرس‌ها ترتیب امتحان کلاینت است
    const domainAddrs = [domain, ...v4, ...v6.map((ip: string) => `[${ip}]`)];
    const cleanAddrs = cleanIPs;
    const addrs = cleanIPsFirst
        ? [...cleanAddrs, ...domainAddrs]
        : [...domainAddrs, ...cleanAddrs];

    return addrs.concatIf(!isFragment, customCdnAddrs);
}

export function generateRemark(
    index: number,
    port: number,
    address: string,
    protocol: string,
    domain: string,
    isFragment: boolean,
    isChain: boolean
): string {
    const { cleanIPs, customCdnAddrs, customDomain, mainDomain, upstreamParams: { upstreamServer } } = getSettings();

    const chainSign = isChain ? '🔗 ' : '';
    const protoSign = protocol === _VL_ ? _VL_CAP_ : _TR_CAP_;

    const fragmentSign = isFragment ? 'F ' : '';
    const customDomainSign = domain === customDomain && domain !== mainDomain ? 'D ' : '';
    const customCdnSign = customCdnAddrs.includes(address) ? 'C ' : '';
    const configType = `${fragmentSign}${customDomainSign}${customCdnSign}`;

    let addressType;
    cleanIPs.includes(address)
        ? addressType = 'Clean IP'
        : addressType = isDomain(address) ? 'Domain' : isIPv4(address) ? 'IPv4' : isIPv6(address) ? 'IPv6' : '';

    return address === upstreamServer
        ? `⚡ ${index}. ${chainSign}${protoSign} ${configType}- Upstream Proxy`
        : `⚡ ${index}. ${chainSign}${protoSign} ${configType}- ${addressType} : ${port}`;
}

// ---------- ماسک کیس SNI (0x20-encoding ضد-DPI) — قطعی‌شده (v0.8.42) ----------
// کیسِ مخلوط SNI برای فرار از امضای DPI حساس-به-کیس است (DNS case-insensitive است
// ولی قواعد SNI-based فیلترچی معمولاً فقط شکل canonical را می‌شناسند). اما
// Math.random اینجا بدنه‌ی ساب را تابعِ ورودی‌هایش نمی‌کرد: هر نسلِ تولید، برای
// ETagِ ثابت بایت‌های متفاوت می‌ساخت — دقیقاً ناسازگاری‌ای که v0.8.31 (اکانت‌های
// WARP) و v0.8.41 (رکوردهای DNS) برای قرارداد ETag/subBodyCache بستند؛ کلید
// subBodyCache خودِ ETag است، پس نسلی تازه با کیس متفاوت زیر همان کلید بازنویسی
// می‌شد و کلاینتِ شرطی 304 می‌گرفت و کیسِ کهنه را نگه می‌داشت.
// حالا بیت کیسِ هر کاراکتر از هش محتوایی خود رشته می‌آید (FNV-1a seed +
// splitmix32 per-position):
//   • قطعی — همان ورودی، همان خروجی؛ بدنه = تابعِ صرفِ settings/WARP/DNS
//   • تنوع بین پروفایل‌ها حفظ است — هر دامنه الگوی کیس مخصوص خودش را دارد
//     (ضد خوشه‌بندی: همه‌ی پروفایل‌ها یک کلاس SNI-کیس نمی‌شوند؛ همان رویکرد
//     seeded‌ی pickFingerprint برای fp)
// توازن کیس هم محفوظ است: خروجی splitmix32 خوب مخلوط است و بیت آخر آن ~۵۰/۵۰.
export function randomUpperCase(str: string): string {
    let seed = 2166136261;
    for (let i = 0; i < str.length; i++) {
        seed = Math.imul(seed ^ str.charCodeAt(i), 16777619);
    }
    seed >>>= 0;

    let result = '';
    for (let i = 0; i < str.length; i++) {
        result += splitmix32(seed + i) & 1 ? str[i].toUpperCase() : str[i];
    }

    return result;
}

// ---------- مسیر WS توکن‌دار — ضد پروب فعال (معکوس‌مهندسی DPI) ----------
// قبل: مسیر WS برای هر کانفیگ تصادفی بود ولی ورکر هیچ اعتبارسنجی‌ای نمی‌کرد →
// هر پروب‌گری روی wss://domain/vl/<هرچیزی> پاس 101 می‌گرفت — سیگنال قطعیِ
// «این سایت یک ورکر پروکسی است» برای active-probing فیلترچی (بعدش بن IP/SNI).
// حالا: توکن = مخلوط‌سازی آشانه‌ایِ securePath + پروتکل (۹۶ بیت)؛ بدون
// securePath غیرقابل حدس است و مسیرِ داخل TLS هم برای DPI نامرئی می‌ماند.
// سینک است تا امضای ۴ کرنل (xray/sing-box/clash/raw) دست نخورد.

function foldLanes(input: string): [number, number, number, number] {
    let a = 2166136261, b = 16777619, c = 2654435761, d = 40503;
    for (let i = 0; i < input.length; i++) {
        const ch = input.charCodeAt(i);
        a = Math.imul(a ^ ch, 16777619);
        b = Math.imul(b ^ ch, 2246822519);
        c = Math.imul(c ^ (ch + i), 3266489917);
        d = Math.imul(d ^ Math.imul(ch, i + 1), 668265263);
    }
    return [a, b, c, d];
}

function splitmix32(x: number): number {
    x = (x + 0x9e3779b9) | 0;
    let t = Math.imul(x ^ (x >>> 16), 0x21f0aaad);
    t = Math.imul(t ^ (t >>> 15), 0x735a2d97);
    return (t ^ (t >>> 15)) >>> 0;
}

export function deriveWsToken(securePath: string, protocol: 'vl' | 'tr'): string {
    const [a, b, c, d] = foldLanes(`ws-path:${protocol}:${securePath}`);
    return [
        splitmix32(a),
        splitmix32(b ^ c),
        splitmix32(c ^ a),
        splitmix32(d ^ b)
    ].map(n => n.toString(16).padStart(8, '0')).join('').slice(0, 24);
}

/** روت مسیر WS: فقط '/vl/<token>' و '/tr/<token>' معتبر — بقیه null (پاس fallback) */
export function getWsRoute(pathname: string, securePath: string): 'vl' | 'tr' | null {
    const slash = pathname.indexOf('/', 1);
    const protocol = slash === -1 ? pathname.slice(1) : pathname.slice(1, slash);
    if (protocol !== 'vl' && protocol !== 'tr') return null;

    const token = slash === -1 ? '' : pathname.slice(slash + 1);
    return token && token === deriveWsToken(securePath, protocol) ? protocol : null;
}

// ---------- چرخش اثرانگشت uTLS — ضد خوشه‌بندی JA3 ----------
// همه‌ی پروفایل‌ها با fp یکسان یعنی «یک کلاس JA3 واحد» — یک قانون DPI همه را
// با هم می‌کشد. چرخش قطعی (نه تصادفی تا تست‌پذیر بماند) با سهم غالب chrome:
// ۶۰٪ chrome، ۲۰٪ ios، ۲۰٪ firefox — هر سه اثرانگشت واقعی و رایج مرورگرند.

const FINGERPRINT_POOL: readonly Fingerprint[] = ['chrome', 'chrome', 'chrome', 'ios', 'firefox'];

export function pickFingerprint(seed: number): Fingerprint {
    return FINGERPRINT_POOL[Math.abs(seed) % FINGERPRINT_POOL.length];
}

export function generateWsPath(protocol: string): string {
    const proto = protocol === _VL_ ? 'vl' : 'tr';
    const { securePath } = getGlobals();
    return `/${proto}/${deriveWsToken(securePath, proto)}`;
}

export function base64ToDecimal(base64: string): number[] {
    // v0.8.68 — رشته‌ی خالی دیگر کرش نمی‌کند: atob('') رشته‌ی خالی می‌دهد و
    // ''.match(/.{2}/g) همان null است؛ یعنی هر ساب‌های warp سه هسته روی
    // اکانت‌های embedded (بعد از خالی‌شدن reserved در f8791e4 و تا قبل از
    // fetch موفق اکانت‌ها) با TypeError ۵۰۰ می‌شدند. مقدار خنثی [0,0,0] همان
    // fallbackِ «warpReservedBytes خاموش» است — پروفایل مرده ولی ساختار سالم،
    // به‌جای crash (همان قرارداد fail-safe v0.8.23: سرویس با اکانت ناقص هرگز
    // ۵۰۰ نمی‌دهد).
    if (!base64) return [0, 0, 0];

    const binaryString = atob(base64);
    const hexString = Array
        .from(binaryString)
        .map(char => char.charCodeAt(0).toString(16).padStart(2, '0'))
        .join('');

    const decimalArray = hexString
        .match(/.{2}/g)!
        .map(hex => parseInt(hex, 16));

    return decimalArray;
}

export function isDomain(address: string): boolean {
    if (!address) return false;
    const domainRegex = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
    return domainRegex.test(address);
}

export function isIPv4(address: string): boolean {
    const ipv4Pattern = /^(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)(?:\/([0-9]|[1-2][0-9]|3[0-2]))?$/;
    return ipv4Pattern.test(address);
}

export function isIPv6(address: string): boolean {
    const ipv6Pattern = /^\[(?:(?:[a-fA-F0-9]{1,4}:){7}[a-fA-F0-9]{1,4}|(?:[a-fA-F0-9]{1,4}:){1,7}:|::(?:[a-fA-F0-9]{1,4}:){0,7}|(?:[a-fA-F0-9]{1,4}:){1,6}:[a-fA-F0-9]{1,4}|(?:[a-fA-F0-9]{1,4}:){1,5}(?::[a-fA-F0-9]{1,4}){1,2}|(?:[a-fA-F0-9]{1,4}:){1,4}(?::[a-fA-F0-9]{1,4}){1,3}|(?:[a-fA-F0-9]{1,4}:){1,3}(?::[a-fA-F0-9]{1,4}){1,4}|(?:[a-fA-F0-9]{1,4}:){1,2}(?::[a-fA-F0-9]{1,4}){1,5}|[a-fA-F0-9]{1,4}:(?::[a-fA-F0-9]{1,4}){1,6})\](?:\/(1[0-1][0-9]|12[0-8]|[0-9]?[0-9]))?$/;
    return ipv6Pattern.test(address);
}

export function isIPv4CIDR(value: string) {
    const ipv4CidrRegex = /^(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\/(?:[0-9]|[1-2][0-9]|3[0-2]))?$/;
    return ipv4CidrRegex.test(value);
}

export function isIPv6CIDR(value: string) {
    const ipv6CidrRegex = /^(?:(?:[a-fA-F0-9]{1,4}:){7}[a-fA-F0-9]{1,4}|(?:[a-fA-F0-9]{1,4}:){1,7}:|(?:[a-fA-F0-9]{1,4}:){1,6}:[a-fA-F0-9]{1,4}|(?:[a-fA-F0-9]{1,4}:){1,5}(?::[a-fA-F0-9]{1,4}){1,2}|(?:[a-fA-F0-9]{1,4}:){1,4}(?::[a-fA-F0-9]{1,4}){1,3}|(?:[a-fA-F0-9]{1,4}:){1,3}(?::[a-fA-F0-9]{1,4}){1,4}|(?:[a-fA-F0-9]{1,4}:){1,2}(?::[a-fA-F0-9]{1,4}){1,5}|[a-fA-F0-9]{1,4}:(?::[a-fA-F0-9]{1,4}){1,6}|:(?::[a-fA-F0-9]{1,4}){1,7}|::)(?:\/(?:12[0-8]|1[01]?[0-9]|[0-9]?[0-9]))?$/;
    return ipv6CidrRegex.test(value);
}

export function isValidUrl(value: string) {
    try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:';
    } catch (err) {
        return false;
    }
}

export function isBase64(str: string): boolean {
    if (!str || str.length % 4 !== 0) return false;
    return /^[A-Za-z0-9+/=\r\n]+$/.test(str);
}

export function isHex(str: string): boolean {
    return /^(?=(?:[0-9A-Fa-f]{2})*$)[0-9A-Fa-f]+$/.test(str);
}

export function getDomain(url: string) {
    try {
        const newUrl = new URL(url);
        const host = newUrl.hostname;
        const isHostDomain = isDomain(host);

        return {
            host,
            isHostDomain
        };
    } catch {
        return {
            host: '',
            isHostDomain: false
        };
    }
}

export function selectSniHost(address: string, domain: string) {
    const { customCdnAddrs, customCdnHost, customCdnSni } = getSettings();
    const isCustomAddr = customCdnAddrs.includes(address);
    const sni = isCustomAddr ? customCdnSni : randomUpperCase(domain);
    const host = isCustomAddr ? customCdnHost : domain;

    return { host, sni, allowInsecure: isCustomAddr };
}

export function parseHostPort(input: string, brackets?: boolean): { host: string, port: number } {
    const regex = /^(?:\[(?<ipv6>.+?)\]|(?<host>[^:]+))(:(?<port>\d+))?$/;
    const match = input.match(regex);

    if (!match || !match.groups) return { host: '', port: 0 };
    const { ipv6, host: plainHost, port: portStr } = match.groups;

    let host = ipv6 ?? plainHost ?? '';
    if (brackets && ipv6) host = `[${ipv6}]`;
    const port = portStr ? Number(portStr) : 0;

    return { host, port };
}

export function isHttps(port: number): boolean {
    const { httpsPorts } = getSettings();
    return httpsPorts.includes(port);
}

const isBypass = (type: string) => type === 'direct';
const isBlock = (type: string) => type === 'block';

export function accRoutingRules(geoAssets: GeoAsset[]) {
    const {
        customBypassRules,
        customBypassSanctionRules,
        customBlockRules
    } = getSettings();

    return {
        bypass: {
            geosites: geoAssets
                .filter(rule => isBypass(rule.type))
                .map(rule => rule.geosite),
            geoips: geoAssets
                .filter(rule => isBypass(rule.type) && rule.geoip)
                .map(rule => rule.geoip!),
            domains: [
                ...customBypassRules.filter(isDomain),
                ...customBypassSanctionRules.filter(isDomain)
            ],
            ips: customBypassRules.filter(rule => !isDomain(rule))
        },
        block: {
            geosites: geoAssets
                .filter(rule => isBlock(rule.type))
                .map(rule => rule.geosite),
            geoips: geoAssets
                .filter(rule => isBlock(rule.type) && rule.geoip)
                .map(rule => rule.geoip!),
            domains: customBlockRules.filter(isDomain),
            ips: customBlockRules.filter(rule => !isDomain(rule))
        }
    };
}

export function accDnsRules(geoAssets: GeoAsset[]) {
    const {
        localDNS,
        antiSanctionDNS,
        customBypassRules,
        customBypassSanctionRules,
        customBlockRules
    } = getSettings();

    return {
        bypass: {
            localDNS: {
                geositeGeoips: geoAssets
                    .filter(({ type, geoip, dns }) => isBypass(type) && geoip && dns === localDNS)
                    .map(({ geosite, geoip }) => ({ geosite, geoip })),
                geosites: geoAssets
                    .filter(({ type, geoip, dns }) => isBypass(type) && !geoip && dns === localDNS)
                    .map(rule => rule.geosite),
                domains: customBypassRules.filter(isDomain)
            },
            antiSanctionDNS: {
                geosites: geoAssets
                    .filter(rule => isBypass(rule.type) && rule.dns === antiSanctionDNS)
                    .map(rule => rule.geosite),
                domains: customBypassSanctionRules.filter(isDomain)
            }
        },
        block: {
            geosites: geoAssets
                .filter(rule => isBlock(rule.type))
                .map(rule => rule.geosite),
            domains: customBlockRules.filter(isDomain)
        }
    };
}

export function toRange(min?: number, max?: number) {
    if (!min || !max) return undefined;
    if (min === max) return String(min);
    return `${min}-${max}`;
}

Array.prototype.concatIf = function <T>(condition: boolean, concat: T | T[]): T[] {
    if (!condition) return this;
    if (Array.isArray(concat)) return [...this, ...concat];
    return [...this, concat]
}

Object.prototype.omitEmpty = function <T>(): T | undefined {
    if (Object.keys(this).length === 0) return undefined;
    return this as T;
}

export function extractProxyParams(chainProxy: string) {
    if (!chainProxy) return {};

    let url = new URL(chainProxy);
    const protocol = url.protocol.slice(0, -1);
    const stdProtocol = protocol === 'ss' ? _SS_ : protocol.replace('socks5', 'socks');

    if (stdProtocol === _VM_) {
        const config = JSON.parse(base64DecodeUtf8(url.host));
        return {
            protocol: stdProtocol,
            uuid: config.id,
            server: config.add,
            port: +config.port,
            aid: +config.aid,
            type: config.net,
            headerType: config.type,
            serviceName: config.path,
            authority: config.authority,
            path: config.path || undefined,
            host: config.host || undefined,
            security: config.tls,
            sni: config.sni,
            fp: config.fp,
            alpn: config.alpn || undefined
        };
    }

    const configParams: Record<string, string | number | undefined> = {
        protocol: stdProtocol,
        server: url.hostname,
        port: +url.port
    };

    const parseParams = (queryParams: boolean, customParams: Record<string, string | undefined>) => {
        if (queryParams) {
            for (const [key, value] of url.searchParams) {
                configParams[key] = value || undefined;
            }
        }

        return {
            ...configParams,
            ...customParams
        };
    }

    switch (stdProtocol) {
        case _VL_:
            return parseParams(true, {
                uuid: url.username
            });

        case _TR_:
            return parseParams(true, {
                password: url.username
            });

        case _SS_:
            const auth = base64DecodeUtf8(url.username);
            const [first, ...rest] = auth.split(':');
            return parseParams(true, {
                method: first,
                password: rest.join(':')
            });

        case 'socks':
        case 'http':
            let user, pass;
            try {
                const userInfo = base64DecodeUtf8(url.username);
                if (userInfo.includes(':')) [user, pass] = userInfo.split(':');
            } catch (error) {
                user = url.username;
                pass = url.password;
            }

            return parseParams(false, {
                user: user || undefined,
                pass: pass || undefined
            });

        default:
            return {};
    }
}

export function extractUpstreamParams(upstreamProxy: string): UpstreamProxy {
    let upstreamServer, upstreamPort;
    if (upstreamProxy) ({ host: upstreamServer, port: upstreamPort } = parseHostPort(upstreamProxy, true));
    return { upstreamServer, upstreamPort };
}