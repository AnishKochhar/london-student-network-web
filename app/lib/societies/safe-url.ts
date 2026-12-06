/** Returns the URL only when it is a plain http(s) URL, otherwise null. */
export function safeHttpUrl(value: string | null | undefined): string | null {
    if (!value) return null;
    const trimmed = value.trim();
    try {
        const url = new URL(trimmed);
        return url.protocol === "http:" || url.protocol === "https:" ? trimmed : null;
    } catch {
        return null;
    }
}
