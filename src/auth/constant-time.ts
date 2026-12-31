/**
 * مقایسه‌ی constant-time — یکسان بودن بدون نشت زمانی از روی طول/محتوای رشته.
 * (از auth.ts جدا شد تا ماژول password.ts هم از همان پیاده‌سازی استفاده کند)
 */
export function constantTimeEqual(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
        diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }
    return diff === 0;
}
