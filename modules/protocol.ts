import {
    MAX_USERNAME_BYTES,
    STREAM_TYPE_LENGTH,
    STREAM_TYPES,
    USER_ID_LENGTH,
    CHAT_SUBTYPES,
} from '@/components/constants';
import {
    decodeAudioFramePayload,
    encodeAudioFramePayload,
} from '@/modules/audio/framing';
import {
    AudioCapabilities,
    AudioFramePacket,
    NegotiatedAudioConfig,
} from '@/modules/audio/types';
import {
    decodeVideoFramePayload,
    encodeVideoFramePayload,
} from '@/modules/video/framing';
import {
    NegotiatedVideoConfig,
    VideoCapabilities,
    VideoFramePacket,
} from '@/modules/video/types';

export type User = {
    name: string;
    id: string;
    isSpeaking: boolean;
};

export type ParsedMessage =
    | { type: 'AUDIO'; userId: string; buffer: Uint8Array }
    | { type: 'AUDIO_FRAME'; userId: string; frame: AudioFramePacket; rawByteLength: number }
    | { type: 'AUDIO_CAPABILITIES'; userId: string; capabilities: AudioCapabilities }
    | { type: 'AUDIO_CONFIG'; config: NegotiatedAudioConfig }
    | { type: 'USER_LIST_UPDATE'; users: User[] }
    | { type: 'SCREEN_SHARE'; userId: string; buffer: Uint8Array }
    | { type: 'SCREEN_SHARE_STOP'; userId: string }
    | { type: 'SCREEN_SHARE_START'; userId: string; mimeType: string }
    | { type: 'VIDEO_FRAME'; userId: string; frame: VideoFramePacket; rawByteLength: number }
    | { type: 'VIDEO_CAPABILITIES'; userId: string; capabilities: VideoCapabilities }
    | { type: 'VIDEO_CONFIG'; config: NegotiatedVideoConfig }
    | { type: 'VIDEO_KEYFRAME_REQUEST'; userId: string }
    | { type: 'CHAT'; userId: string; subType: 'TEXT'; text: string; timestamp: number }
    | { type: 'CHAT'; userId: string; subType: 'IMAGE'; image: Uint8Array; timestamp: number }
    | { type: 'UNKNOWN'; userId: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Truncates a string so its UTF-8 encoding fits within `maxBytes` without
 * splitting multi-byte characters or surrogate pairs.
 */
export function truncateUtf8(input: string, maxBytes: number): string {
    if (maxBytes <= 0 || input.length === 0) return '';
    if (encoder.encode(input).byteLength <= maxBytes) return input;

    let result = '';
    let usedBytes = 0;
    for (const ch of input) {
        const chBytes = encoder.encode(ch).byteLength;
        if (usedBytes + chBytes > maxBytes) break;
        result += ch;
        usedBytes += chBytes;
    }
    return result;
}

/**
 * Sniffs safe raster image MIME types from magic bytes.
 * Intentionally excludes SVG to avoid script execution when opened in a new tab.
 */
export function detectImageMimeType(data: Uint8Array): string {
    if (
        data.byteLength >= 8 &&
        data[0] === 0x89 &&
        data[1] === 0x50 &&
        data[2] === 0x4e &&
        data[3] === 0x47 &&
        data[4] === 0x0d &&
        data[5] === 0x0a &&
        data[6] === 0x1a &&
        data[7] === 0x0a
    ) {
        return 'image/png';
    }
    if (data.byteLength >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
        return 'image/jpeg';
    }
    if (
        data.byteLength >= 6 &&
        data[0] === 0x47 &&
        data[1] === 0x49 &&
        data[2] === 0x46 &&
        data[3] === 0x38 &&
        (data[4] === 0x37 || data[4] === 0x39) &&
        data[5] === 0x61
    ) {
        return 'image/gif';
    }
    if (
        data.byteLength >= 12 &&
        data[0] === 0x52 &&
        data[1] === 0x49 &&
        data[2] === 0x46 &&
        data[3] === 0x46 &&
        data[8] === 0x57 &&
        data[9] === 0x45 &&
        data[10] === 0x42 &&
        data[11] === 0x50
    ) {
        return 'image/webp';
    }
    if (
        data.byteLength >= 12 &&
        data[4] === 0x66 &&
        data[5] === 0x74 &&
        data[6] === 0x79 &&
        data[7] === 0x70 &&
        data[8] === 0x61 &&
        data[9] === 0x76 &&
        data[10] === 0x69 &&
        (data[11] === 0x66 || data[11] === 0x73)
    ) {
        return 'image/avif';
    }
    if (data.byteLength >= 2 && data[0] === 0x42 && data[1] === 0x4d) {
        return 'image/bmp';
    }
    return 'image/png';
}

export const BASE_RECONNECT_DELAY_MS = 1000;
export const MAX_RECONNECT_DELAY_MS = 15000;

/**
 * Computes exponential-backoff reconnect delay with +-15% jitter.
 */
export function computeReconnectDelayMs(attempt: number, randomValue = Math.random()): number {
    const exp = BASE_RECONNECT_DELAY_MS * Math.pow(2, Math.max(0, attempt));
    const capped = Math.min(MAX_RECONNECT_DELAY_MS, exp);
    const jitter = 0.85 + Math.max(0, Math.min(1, randomValue)) * 0.3;
    return Math.round(capped * jitter);
}

export function createJoinMessage(userId: string, username: string): Uint8Array {
    const userIdBytes = encoder.encode(userId);
    const usernameBytes = encoder.encode(truncateUtf8(username, MAX_USERNAME_BYTES));

    // Packet: [UserId (36)] + [StreamType (1)] + [Username]
    const buffer = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH + usernameBytes.length);
    let offset = 0;

    buffer.set(userIdBytes);
    offset += USER_ID_LENGTH;

    buffer[offset] = STREAM_TYPES.JOIN_REQUEST;
    offset += STREAM_TYPE_LENGTH;

    buffer.set(usernameBytes, offset);

    return buffer;
}

export function createAudioMessage(userId: string, pcmData: Uint8Array): Uint8Array {
    const userIdBytes = encoder.encode(userId);

    // Legacy Packet: [UserId (36)] + [StreamType.AUDIO (1)] + [Raw Int16LE PCM]
    const buffer = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH + pcmData.byteLength);

    buffer.set(userIdBytes);
    buffer[USER_ID_LENGTH] = STREAM_TYPES.AUDIO;
    buffer.set(pcmData, USER_ID_LENGTH + STREAM_TYPE_LENGTH);

    return buffer;
}

export function createAudioFrameMessage(userId: string, frame: AudioFramePacket): Uint8Array {
    const userIdBytes = encoder.encode(userId);
    const framePayload = encodeAudioFramePayload(frame);

    // Packet: [UserId (36)] + [StreamType.AUDIO_FRAME (1)] + [AudioFrameHeader (14)] + [EncodedPayload]
    const buffer = new Uint8Array(
        USER_ID_LENGTH + STREAM_TYPE_LENGTH + framePayload.byteLength
    );

    buffer.set(userIdBytes);
    buffer[USER_ID_LENGTH] = STREAM_TYPES.AUDIO_FRAME;
    buffer.set(framePayload, USER_ID_LENGTH + STREAM_TYPE_LENGTH);

    return buffer;
}

export function createAudioCapabilitiesMessage(
    userId: string,
    capabilities: AudioCapabilities
): Uint8Array {
    const userIdBytes = encoder.encode(userId);
    const jsonBytes = encoder.encode(JSON.stringify(capabilities));

    // Packet: [UserId (36)] + [StreamType.AUDIO_CAPABILITIES (1)] + [JSON]
    const buffer = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH + jsonBytes.byteLength);

    buffer.set(userIdBytes);
    buffer[USER_ID_LENGTH] = STREAM_TYPES.AUDIO_CAPABILITIES;
    buffer.set(jsonBytes, USER_ID_LENGTH + STREAM_TYPE_LENGTH);

    return buffer;
}

export function createAudioConfigMessage(config: NegotiatedAudioConfig): Uint8Array {
    const jsonBytes = encoder.encode(JSON.stringify(config));

    // Packet: [SystemId (36 zero bytes)] + [StreamType.AUDIO_CONFIG (1)] + [JSON]
    const buffer = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH + jsonBytes.byteLength);

    buffer[USER_ID_LENGTH] = STREAM_TYPES.AUDIO_CONFIG;
    buffer.set(jsonBytes, USER_ID_LENGTH + STREAM_TYPE_LENGTH);

    return buffer;
}

export function createVideoFrameMessage(userId: string, frame: VideoFramePacket): Uint8Array {
    const userIdBytes = encoder.encode(userId);
    const framePayload = encodeVideoFramePayload(frame);

    // Packet: [UserId (36)] + [StreamType.VIDEO_FRAME (1)] + [VideoFrameHeader (20)] + [Desc?] + [EncodedChunk]
    const buffer = new Uint8Array(
        USER_ID_LENGTH + STREAM_TYPE_LENGTH + framePayload.byteLength
    );

    buffer.set(userIdBytes);
    buffer[USER_ID_LENGTH] = STREAM_TYPES.VIDEO_FRAME;
    buffer.set(framePayload, USER_ID_LENGTH + STREAM_TYPE_LENGTH);

    return buffer;
}

export function createVideoCapabilitiesMessage(
    userId: string,
    capabilities: VideoCapabilities
): Uint8Array {
    const userIdBytes = encoder.encode(userId);
    const jsonBytes = encoder.encode(JSON.stringify(capabilities));

    const buffer = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH + jsonBytes.byteLength);
    buffer.set(userIdBytes);
    buffer[USER_ID_LENGTH] = STREAM_TYPES.VIDEO_CAPABILITIES;
    buffer.set(jsonBytes, USER_ID_LENGTH + STREAM_TYPE_LENGTH);
    return buffer;
}

export function createVideoConfigMessage(config: NegotiatedVideoConfig): Uint8Array {
    const jsonBytes = encoder.encode(JSON.stringify(config));
    const buffer = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH + jsonBytes.byteLength);
    buffer[USER_ID_LENGTH] = STREAM_TYPES.VIDEO_CONFIG;
    buffer.set(jsonBytes, USER_ID_LENGTH + STREAM_TYPE_LENGTH);
    return buffer;
}

export function createVideoKeyframeRequestMessage(userId: string): Uint8Array {
    const userIdBytes = encoder.encode(userId);
    const buffer = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH);
    buffer.set(userIdBytes);
    buffer[USER_ID_LENGTH] = STREAM_TYPES.VIDEO_KEYFRAME_REQUEST;
    return buffer;
}

export function createScreenShareMessage(userId: string, videoData: Uint8Array): Uint8Array {
    const userIdBytes = encoder.encode(userId);

    // Packet: [UserId (36)] + [StreamType (1)] + [Video Data]
    const buffer = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH + videoData.byteLength);

    buffer.set(userIdBytes);
    buffer[USER_ID_LENGTH] = STREAM_TYPES.SCREEN_SHARE;
    buffer.set(videoData, USER_ID_LENGTH + STREAM_TYPE_LENGTH);

    return buffer;
}

export function createScreenShareStopMessage(userId: string): Uint8Array {
    const userIdBytes = encoder.encode(userId);

    // Packet: [UserId (36)] + [StreamType (1)]
    const buffer = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH);

    buffer.set(userIdBytes);
    buffer[USER_ID_LENGTH] = STREAM_TYPES.SCREEN_SHARE_STOP;

    return buffer;
}

export function createScreenShareStartMessage(userId: string, mimeType: string): Uint8Array {
    const userIdBytes = encoder.encode(userId);
    const mimeBytes = encoder.encode(mimeType);

    // Packet: [UserId (36)] + [StreamType (1)] + [MimeType]
    const buffer = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH + mimeBytes.length);

    buffer.set(userIdBytes);
    buffer[USER_ID_LENGTH] = STREAM_TYPES.SCREEN_SHARE_START;
    buffer.set(mimeBytes, USER_ID_LENGTH + STREAM_TYPE_LENGTH);

    return buffer;
}

export function createChatTextMessage(userId: string, text: string): Uint8Array {
    const userIdBytes = encoder.encode(userId);
    const textBytes = encoder.encode(text);

    // Packet: [UserId (36)] + [StreamType (1)] + [SubType (1)] + [Timestamp (8)] + [Text]
    const buffer = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH + 1 + 8 + textBytes.length);

    let offset = 0;
    buffer.set(userIdBytes, offset);
    offset += USER_ID_LENGTH;

    buffer[offset] = STREAM_TYPES.CHAT;
    offset += STREAM_TYPE_LENGTH;

    buffer[offset] = CHAT_SUBTYPES.TEXT;
    offset += 1;

    // Timestamp
    const view = new DataView(buffer.buffer);
    view.setFloat64(offset, Date.now(), true); // Little endian
    offset += 8;

    buffer.set(textBytes, offset);

    return buffer;
}

export function createChatImageMessage(userId: string, imageBytes: Uint8Array): Uint8Array {
    const userIdBytes = encoder.encode(userId);

    // Packet: [UserId (36)] + [StreamType (1)] + [SubType (1)] + [Timestamp (8)] + [Image Data]
    const buffer = new Uint8Array(
        USER_ID_LENGTH + STREAM_TYPE_LENGTH + 1 + 8 + imageBytes.byteLength
    );

    let offset = 0;
    buffer.set(userIdBytes, offset);
    offset += USER_ID_LENGTH;

    buffer[offset] = STREAM_TYPES.CHAT;
    offset += STREAM_TYPE_LENGTH;

    buffer[offset] = CHAT_SUBTYPES.IMAGE;
    offset += 1;

    // Timestamp
    const view = new DataView(buffer.buffer);
    view.setFloat64(offset, Date.now(), true);
    offset += 8;

    buffer.set(imageBytes, offset);

    return buffer;
}

export function parseMessage(data: ArrayBuffer): ParsedMessage {
    const bytes = new Uint8Array(data);
    if (bytes.byteLength < USER_ID_LENGTH + STREAM_TYPE_LENGTH) {
        return { type: 'UNKNOWN', userId: '' };
    }

    const userIdBytes = bytes.slice(0, USER_ID_LENGTH);
    const streamType = bytes[USER_ID_LENGTH];
    const payload = bytes.slice(USER_ID_LENGTH + STREAM_TYPE_LENGTH);

    const userId = decoder.decode(userIdBytes);

    if (streamType === STREAM_TYPES.AUDIO) {
        return { type: 'AUDIO', userId, buffer: payload };
    } else if (streamType === STREAM_TYPES.AUDIO_FRAME) {
        const frame = decodeAudioFramePayload(payload);
        if (!frame) {
            return { type: 'UNKNOWN', userId };
        }
        return {
            type: 'AUDIO_FRAME',
            userId,
            frame,
            rawByteLength: bytes.byteLength,
        };
    } else if (streamType === STREAM_TYPES.AUDIO_CAPABILITIES) {
        try {
            const capabilities = JSON.parse(decoder.decode(payload)) as AudioCapabilities;
            if (capabilities && Array.isArray(capabilities.decode)) {
                return { type: 'AUDIO_CAPABILITIES', userId, capabilities };
            }
        } catch {
            // Invalid JSON
        }
        return { type: 'UNKNOWN', userId };
    } else if (streamType === STREAM_TYPES.AUDIO_CONFIG) {
        try {
            const config = JSON.parse(decoder.decode(payload)) as NegotiatedAudioConfig;
            if (
                config &&
                typeof config.codec === 'string' &&
                Array.isArray(config.commonDecodeCodecs)
            ) {
                return { type: 'AUDIO_CONFIG', config };
            }
        } catch {
            // Invalid JSON
        }
        return { type: 'UNKNOWN', userId };
    } else if (streamType === STREAM_TYPES.USER_LIST_UPDATE) {
        const users = parseUserList(payload);
        return { type: 'USER_LIST_UPDATE', users };
    } else if (streamType === STREAM_TYPES.SCREEN_SHARE) {
        return { type: 'SCREEN_SHARE', userId, buffer: payload };
    } else if (streamType === STREAM_TYPES.SCREEN_SHARE_STOP) {
        return { type: 'SCREEN_SHARE_STOP', userId };
    } else if (streamType === STREAM_TYPES.SCREEN_SHARE_START) {
        const mimeType = decoder.decode(payload);
        return { type: 'SCREEN_SHARE_START', userId, mimeType };
    } else if (streamType === STREAM_TYPES.VIDEO_FRAME) {
        const frame = decodeVideoFramePayload(payload);
        if (!frame) {
            return { type: 'UNKNOWN', userId };
        }
        return {
            type: 'VIDEO_FRAME',
            userId,
            frame,
            rawByteLength: bytes.byteLength,
        };
    } else if (streamType === STREAM_TYPES.VIDEO_CAPABILITIES) {
        try {
            const capabilities = JSON.parse(decoder.decode(payload)) as VideoCapabilities;
            if (capabilities && Array.isArray(capabilities.decode)) {
                return { type: 'VIDEO_CAPABILITIES', userId, capabilities };
            }
        } catch {
            // Invalid JSON
        }
        return { type: 'UNKNOWN', userId };
    } else if (streamType === STREAM_TYPES.VIDEO_CONFIG) {
        try {
            const config = JSON.parse(decoder.decode(payload)) as NegotiatedVideoConfig;
            if (
                config &&
                typeof config.codec === 'string' &&
                Array.isArray(config.commonDecodeCodecs)
            ) {
                return { type: 'VIDEO_CONFIG', config };
            }
        } catch {
            // Invalid JSON
        }
        return { type: 'UNKNOWN', userId };
    } else if (streamType === STREAM_TYPES.VIDEO_KEYFRAME_REQUEST) {
        return { type: 'VIDEO_KEYFRAME_REQUEST', userId };
    } else if (streamType === STREAM_TYPES.CHAT) {
        if (payload.byteLength < 9) {
            return { type: 'UNKNOWN', userId };
        }
        const subType = payload[0];
        const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const timestamp = view.getFloat64(1, true); // Offset 1 (after subType)
        const content = payload.slice(1 + 8); // SubType(1) + Timestamp(8)

        if (subType === CHAT_SUBTYPES.TEXT) {
            const text = decoder.decode(content);
            return { type: 'CHAT', userId, subType: 'TEXT', text, timestamp };
        } else if (subType === CHAT_SUBTYPES.IMAGE) {
            return { type: 'CHAT', userId, subType: 'IMAGE', image: content, timestamp };
        }
    }

    return { type: 'UNKNOWN', userId };
}

function parseUserList(buffer: Uint8Array): User[] {
    if (buffer.byteLength < 1) {
        return [];
    }

    let offset = 0;
    const userCount = buffer[offset];
    offset += 1;

    const users: User[] = [];

    for (let i = 0; i < userCount; i++) {
        if (offset + USER_ID_LENGTH + 1 > buffer.byteLength) {
            break;
        }

        const idBytes = buffer.slice(offset, offset + USER_ID_LENGTH);
        offset += USER_ID_LENGTH;
        const id = decoder.decode(idBytes);

        const nameLength = buffer[offset];
        offset += 1;

        if (offset + nameLength > buffer.byteLength) {
            break;
        }

        const nameBytes = buffer.slice(offset, offset + nameLength);
        offset += nameLength;
        const name = decoder.decode(nameBytes);

        users.push({
            id,
            name,
            isSpeaking: false,
        });
    }
    return users;
}
