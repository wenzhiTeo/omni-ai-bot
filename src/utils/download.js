export const DEFAULT_MAX_BYTES = 15 * 1024 * 1024; // 15 MB safety cap for 1 GB VPS

export class AttachmentTooLargeError extends Error {
    constructor(maxBytes, actualBytes = null) {
        const limitMb = (maxBytes / (1024 * 1024)).toFixed(0);
        super(`Attachment exceeds maximum size of ${limitMb} MB`);
        this.name = "AttachmentTooLargeError";
        this.code = "ATTACHMENT_TOO_LARGE";
        this.maxBytes = maxBytes;
        this.actualBytes = actualBytes;
    }
}

/**
 * Download a URL into a Buffer, with timeout, size limit (streaming guard against OOM), and retries.
 * `headers` lets an adapter pass auth (WhatsApp media needs a bearer token).
 */
export async function downloadBuffer(
    url,
    { timeout = 15000, retries = 3, headers, maxBytes = DEFAULT_MAX_BYTES } = {},
) {
    let lastError;
    for (let attempt = 0; attempt < retries; attempt++) {
        try {
            const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeout) });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);

            const contentLength = Number(response.headers?.get?.("content-length") ?? 0);
            if (maxBytes > 0 && Number.isFinite(contentLength) && contentLength > maxBytes) {
                await response.body?.cancel?.().catch(() => {});
                throw new AttachmentTooLargeError(maxBytes, contentLength);
            }

            if (response.body?.getReader) {
                const reader = response.body.getReader();
                const chunks = [];
                let total = 0;
                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        total += value.byteLength;
                        if (maxBytes > 0 && total > maxBytes) {
                            await reader.cancel().catch(() => {});
                            throw new AttachmentTooLargeError(maxBytes, total);
                        }
                        chunks.push(value);
                    }
                } finally {
                    reader.releaseLock?.();
                }
                return Buffer.concat(chunks, total);
            }

            const buffer = Buffer.from(await response.arrayBuffer());
            if (maxBytes > 0 && buffer.byteLength > maxBytes) {
                throw new AttachmentTooLargeError(maxBytes, buffer.byteLength);
            }
            return buffer;
        } catch (error) {
            if (error?.code === "ATTACHMENT_TOO_LARGE") throw error;
            lastError = error;
            if (attempt < retries - 1) {
                await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
            }
        }
    }
    throw lastError;
}
