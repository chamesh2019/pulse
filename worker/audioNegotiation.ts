import {
    AUDIO_PROTOCOL_VERSION,
    STREAM_TYPE_LENGTH,
    STREAM_TYPES,
    USER_ID_LENGTH,
} from "./constants";

export type AudioCodecName = "opus" | "adpcm-ima" | "pcm-int16";

export interface AudioCapabilities {
    version: number;
    encode: AudioCodecName[];
    decode: AudioCodecName[];
    preferredSampleRate?: number;
    frameDurationMs?: number;
    maxBitrate?: number;
    legacy?: boolean;
}

export interface NegotiatedAudioConfig {
    version: number;
    codec: AudioCodecName;
    commonDecodeCodecs: AudioCodecName[];
    sampleRate: number;
    channels: number;
    bitrate: number;
    frameDurationMs: number;
    useLegacyPcm: boolean;
    reason: string;
}

export const CODEC_PRIORITY: readonly AudioCodecName[] = [
    "opus",
    "adpcm-ima",
    "pcm-int16",
];

const VALID_CODECS = new Set<string>(CODEC_PRIORITY);

export const DEFAULT_OPUS_BITRATE = 32000;
export const MIN_OPUS_BITRATE = 12000;
export const MAX_OPUS_BITRATE = 64000;
export const DEFAULT_FRAME_DURATION_MS = 20;
const SUPPORTED_FRAME_DURATIONS = new Set([20, 40]);

export const LEGACY_CAPABILITIES: AudioCapabilities = {
    version: 0,
    encode: ["pcm-int16"],
    decode: ["pcm-int16"],
    preferredSampleRate: 44100,
    frameDurationMs: DEFAULT_FRAME_DURATION_MS,
    legacy: true,
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function sanitizeCodecList(value: unknown): AudioCodecName[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const seen = new Set<AudioCodecName>();
    for (const item of value) {
        if (typeof item === "string" && VALID_CODECS.has(item)) {
            seen.add(item as AudioCodecName);
        }
    }
    return CODEC_PRIORITY.filter((codec) => seen.has(codec));
}

export function parseAudioCapabilities(payload: Uint8Array): AudioCapabilities | null {
    if (payload.byteLength === 0 || payload.byteLength > 4096) {
        return null;
    }

    try {
        const parsed = JSON.parse(textDecoder.decode(payload)) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object") {
            return null;
        }

        const version = typeof parsed.version === "number" && Number.isInteger(parsed.version) && parsed.version >= 1
            ? parsed.version
            : AUDIO_PROTOCOL_VERSION;

        const encode = sanitizeCodecList(parsed.encode);
        const decode = sanitizeCodecList(parsed.decode);

        if (decode.length === 0) {
            return null;
        }

        const preferredSampleRate =
            typeof parsed.preferredSampleRate === "number" &&
            Number.isFinite(parsed.preferredSampleRate) &&
            parsed.preferredSampleRate >= 8000 &&
            parsed.preferredSampleRate <= 96000
                ? Math.round(parsed.preferredSampleRate)
                : undefined;

        const frameDurationMs =
            typeof parsed.frameDurationMs === "number" &&
            SUPPORTED_FRAME_DURATIONS.has(parsed.frameDurationMs)
                ? parsed.frameDurationMs
                : DEFAULT_FRAME_DURATION_MS;

        const maxBitrate =
            typeof parsed.maxBitrate === "number" &&
            Number.isFinite(parsed.maxBitrate) &&
            parsed.maxBitrate > 0
                ? Math.round(parsed.maxBitrate)
                : undefined;

        return {
            version,
            encode: encode.length > 0 ? encode : ["pcm-int16"],
            decode,
            preferredSampleRate,
            frameDurationMs,
            maxBitrate,
            legacy: false,
        };
    } catch {
        return null;
    }
}

export function defaultAudioConfig(reason = "default"): NegotiatedAudioConfig {
    return {
        version: AUDIO_PROTOCOL_VERSION,
        codec: "opus",
        commonDecodeCodecs: ["opus", "adpcm-ima", "pcm-int16"],
        sampleRate: 48000,
        channels: 1,
        bitrate: DEFAULT_OPUS_BITRATE,
        frameDurationMs: DEFAULT_FRAME_DURATION_MS,
        useLegacyPcm: false,
        reason,
    };
}

export function negotiateRoomAudioConfig(
    peers: Iterable<AudioCapabilities>,
    reason = "negotiated"
): NegotiatedAudioConfig {
    const list = Array.from(peers);
    if (list.length === 0) {
        return defaultAudioConfig(reason);
    }

    if (list.some((peer) => peer.legacy)) {
        return {
            version: AUDIO_PROTOCOL_VERSION,
            codec: "pcm-int16",
            commonDecodeCodecs: ["pcm-int16"],
            sampleRate: 44100,
            channels: 1,
            bitrate: 44100 * 16,
            frameDurationMs: DEFAULT_FRAME_DURATION_MS,
            useLegacyPcm: true,
            reason: "legacy-client-fallback",
        };
    }

    // Intersection of codecs every peer can decode, ordered by priority.
    const commonDecodeCodecs = CODEC_PRIORITY.filter((codec) =>
        list.every((peer) => peer.decode.includes(codec))
    );
    const effectiveDecodeCodecs: AudioCodecName[] =
        commonDecodeCodecs.length > 0 ? commonDecodeCodecs : ["pcm-int16"];

    // Pick highest-priority codec that every peer can decode and at least one peer can encode.
    // Peers with narrower encode capabilities can still pick their best codec inside commonDecodeCodecs.
    const selectedCodec =
        effectiveDecodeCodecs.find((codec) =>
            list.some((peer) => peer.encode.includes(codec))
        ) ?? effectiveDecodeCodecs[0];

    const negotiatedFrameDuration = list.every((peer) => peer.frameDurationMs === 40)
        ? 40
        : DEFAULT_FRAME_DURATION_MS;

    if (selectedCodec === "opus") {
        let targetBitrate = DEFAULT_OPUS_BITRATE;
        for (const peer of list) {
            if (typeof peer.maxBitrate === "number") {
                targetBitrate = Math.min(targetBitrate, peer.maxBitrate);
            }
        }
        targetBitrate = Math.max(MIN_OPUS_BITRATE, Math.min(MAX_OPUS_BITRATE, targetBitrate));

        return {
            version: AUDIO_PROTOCOL_VERSION,
            codec: "opus",
            commonDecodeCodecs: effectiveDecodeCodecs,
            sampleRate: 48000,
            channels: 1,
            bitrate: targetBitrate,
            frameDurationMs: negotiatedFrameDuration,
            useLegacyPcm: false,
            reason,
        };
    }

    if (selectedCodec === "adpcm-ima") {
        return {
            version: AUDIO_PROTOCOL_VERSION,
            codec: "adpcm-ima",
            commonDecodeCodecs: effectiveDecodeCodecs,
            sampleRate: 16000,
            channels: 1,
            bitrate: 16000 * 4,
            frameDurationMs: negotiatedFrameDuration,
            useLegacyPcm: false,
            reason: reason === "negotiated" ? "adpcm-fallback" : reason,
        };
    }

    return {
        version: AUDIO_PROTOCOL_VERSION,
        codec: "pcm-int16",
        commonDecodeCodecs: effectiveDecodeCodecs,
        sampleRate: 44100,
        channels: 1,
        bitrate: 44100 * 16,
        frameDurationMs: negotiatedFrameDuration,
        useLegacyPcm: false,
        reason: reason === "negotiated" ? "pcm-fallback" : reason,
    };
}

export function audioConfigsEqual(
    a: NegotiatedAudioConfig | null,
    b: NegotiatedAudioConfig | null
): boolean {
    if (!a || !b) return false;
    if (
        a.version !== b.version ||
        a.codec !== b.codec ||
        a.sampleRate !== b.sampleRate ||
        a.channels !== b.channels ||
        a.bitrate !== b.bitrate ||
        a.frameDurationMs !== b.frameDurationMs ||
        a.useLegacyPcm !== b.useLegacyPcm ||
        a.commonDecodeCodecs.length !== b.commonDecodeCodecs.length
    ) {
        return false;
    }
    return a.commonDecodeCodecs.every((codec, idx) => codec === b.commonDecodeCodecs[idx]);
}

export function encodeAudioConfigMessage(config: NegotiatedAudioConfig): Uint8Array {
    const payload = textEncoder.encode(JSON.stringify(config));
    const message = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH + payload.byteLength);
    // System ID = 36 zero bytes (same convention as USER_LIST_UPDATE)
    message[USER_ID_LENGTH] = STREAM_TYPES.AUDIO_CONFIG;
    message.set(payload, USER_ID_LENGTH + STREAM_TYPE_LENGTH);
    return message;
}
