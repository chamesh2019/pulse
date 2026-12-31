import { describe, expect, it } from 'vitest';
import {
    MAX_USERNAME_BYTES,
    STREAM_TYPE_LENGTH,
    STREAM_TYPES,
    USER_ID_LENGTH,
} from '@/components/constants';
import {
    computeReconnectDelayMs,
    createJoinMessage,
    detectImageMimeType,
    parseMessage,
    truncateUtf8,
} from '@/modules/protocol';

const encoder = new TextEncoder();

describe('protocol utilities', () => {
    it('detects safe raster image MIME types from magic bytes and refuses SVG', () => {
        expect(
            detectImageMimeType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        ).toBe('image/png');
        expect(detectImageMimeType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
        expect(detectImageMimeType(encoder.encode('GIF89a...'))).toBe('image/gif');
        expect(detectImageMimeType(encoder.encode('RIFF1234WEBP...'))).toBe('image/webp');
        expect(
            detectImageMimeType(
                new Uint8Array([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66])
            )
        ).toBe('image/avif');
        expect(detectImageMimeType(new Uint8Array([0x42, 0x4d, 0x00, 0x00]))).toBe('image/bmp');
        expect(detectImageMimeType(encoder.encode('<svg onload=alert(1)></svg>'))).toBe(
            'image/png'
        );
        expect(detectImageMimeType(new Uint8Array([]))).toBe('image/png');
    });

    it('truncates UTF-8 strings cleanly on code-point boundaries', () => {
        expect(truncateUtf8('Alice', 10)).toBe('Alice');
        expect(truncateUtf8('abcdef', 4)).toBe('abcd');

        // 4-byte emoji should never be split mid-surrogate
        const emojis = '🚀'.repeat(40); // 160 UTF-8 bytes
        const truncated = truncateUtf8(emojis, MAX_USERNAME_BYTES);
        expect(encoder.encode(truncated).byteLength).toBeLessThanOrEqual(MAX_USERNAME_BYTES);
        expect(truncated).toBe('🚀'.repeat(32));

        // 3-byte CJK + trailing character boundary
        const mixed = 'a' + '漢'.repeat(50);
        const mixedTrunc = truncateUtf8(mixed, 10); // 1 + 3*3 = 10
        expect(mixedTrunc).toBe('a漢漢漢');
        expect(encoder.encode(mixedTrunc).byteLength).toBe(10);
    });

    it('caps username UTF-8 byte length in createJoinMessage', () => {
        const userId = '11111111-1111-1111-1111-111111111111';
        const longName = '😀'.repeat(100);
        const packet = createJoinMessage(userId, longName);
        const payloadBytes = packet.byteLength - USER_ID_LENGTH - STREAM_TYPE_LENGTH;
        expect(payloadBytes).toBeLessThanOrEqual(MAX_USERNAME_BYTES);
    });

    it('safely parses valid and truncated USER_LIST_UPDATE payloads', () => {
        const userA = '11111111-1111-1111-1111-111111111111';
        const userB = '22222222-2222-2222-2222-222222222222';
        const nameA = encoder.encode('Alice');
        const nameB = encoder.encode('Bob');

        const payload = new Uint8Array(
            1 + USER_ID_LENGTH + 1 + nameA.length + USER_ID_LENGTH + 1 + nameB.length
        );
        let offset = 0;
        payload[offset++] = 2;
        payload.set(encoder.encode(userA), offset);
        offset += USER_ID_LENGTH;
        payload[offset++] = nameA.length;
        payload.set(nameA, offset);
        offset += nameA.length;
        payload.set(encoder.encode(userB), offset);
        offset += USER_ID_LENGTH;
        payload[offset++] = nameB.length;
        payload.set(nameB, offset);

        const fullMsg = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH + payload.length);
        fullMsg[USER_ID_LENGTH] = STREAM_TYPES.USER_LIST_UPDATE;
        fullMsg.set(payload, USER_ID_LENGTH + STREAM_TYPE_LENGTH);

        const parsed = parseMessage(fullMsg.buffer);
        expect(parsed.type).toBe('USER_LIST_UPDATE');
        if (parsed.type === 'USER_LIST_UPDATE') {
            expect(parsed.users).toEqual([
                { id: userA, name: 'Alice', isSpeaking: false },
                { id: userB, name: 'Bob', isSpeaking: false },
            ]);
        }

        // Truncated before second username completes -> returns only first complete entry
        const truncatedMsg = fullMsg.slice(0, fullMsg.byteLength - 2);
        const parsedTrunc = parseMessage(truncatedMsg.buffer);
        expect(parsedTrunc.type).toBe('USER_LIST_UPDATE');
        if (parsedTrunc.type === 'USER_LIST_UPDATE') {
            expect(parsedTrunc.users).toEqual([{ id: userA, name: 'Alice', isSpeaking: false }]);
        }

        // Empty payload -> returns empty user list cleanly
        const emptyMsg = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH);
        emptyMsg[USER_ID_LENGTH] = STREAM_TYPES.USER_LIST_UPDATE;
        const parsedEmpty = parseMessage(emptyMsg.buffer);
        expect(parsedEmpty).toEqual({ type: 'USER_LIST_UPDATE', users: [] });
    });

    it('computes bounded exponential-backoff reconnect delays with jitter', () => {
        // Midpoint random (0.5) => jitter factor 1.0
        expect(computeReconnectDelayMs(0, 0.5)).toBe(1000);
        expect(computeReconnectDelayMs(1, 0.5)).toBe(2000);
        expect(computeReconnectDelayMs(2, 0.5)).toBe(4000);
        expect(computeReconnectDelayMs(3, 0.5)).toBe(8000);
        expect(computeReconnectDelayMs(4, 0.5)).toBe(15000);
        expect(computeReconnectDelayMs(10, 0.5)).toBe(15000);

        // Bounds check for +-15% jitter
        expect(computeReconnectDelayMs(0, 0)).toBe(850);
        expect(computeReconnectDelayMs(0, 1)).toBe(1150);
    });
});
