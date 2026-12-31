import {
    STREAM_TYPE_LENGTH,
    STREAM_TYPES,
    USER_ID_LENGTH,
    VIDEO_PROTOCOL_VERSION,
} from "./constants";

export type VideoCodecName = "vp9" | "h264" | "vp8" | "av1" | "mse";
export type VideoTransportMode = "webcodecs" | "mse";

export interface VideoCapabilities {
    version: number;
    encode: VideoCodecName[];
    decode: VideoCodecName[];
    maxWidth?: number;
    maxHeight?: number;
    maxBitrate?: number;
    legacy?: boolean;
}

export interface NegotiatedVideoConfig {
    version: number;
    mode: VideoTransportMode;
    codec: VideoCodecName;
    commonDecodeCodecs: VideoCodecName[];
    maxWidth: number;
    maxHeight: number;
    maxBitrate: number;
    reason: string;
}

export const VIDEO_CODEC_PRIORITY: readonly VideoCodecName[] = [
    "vp9",
    "h264",
    "vp8",
    "av1",
    "mse",
];

const VALID_VIDEO_CODECS = new Set<string>(VIDEO_CODEC_PRIORITY);
const DEFAULT_MAX_WIDTH = 1920;
const DEFAULT_MAX_HEIGHT = 1080;
const DEFAULT_MAX_BITRATE = 2_500_000;
const MIN_VIDEO_BITRATE = 400_000;
const MAX_VIDEO_BITRATE = 6_000_000;

export const LEGACY_VIDEO_CAPABILITIES: VideoCapabilities = {
    version: 0,
    encode: ["mse"],
    decode: ["mse"],
    maxWidth: DEFAULT_MAX_WIDTH,
    maxHeight: DEFAULT_MAX_HEIGHT,
    maxBitrate: DEFAULT_MAX_BITRATE,
    legacy: true,
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function sanitizeCodecList(value: unknown): VideoCodecName[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<VideoCodecName>();
    for (const item of value) {
        if (typeof item === "string" && VALID_VIDEO_CODECS.has(item)) {
            seen.add(item as VideoCodecName);
        }
    }
    return VIDEO_CODEC_PRIORITY.filter((codec) => seen.has(codec));
}

export function parseVideoCapabilities(payload: Uint8Array): VideoCapabilities | null {
    if (payload.byteLength === 0 || payload.byteLength > 4096) {
        return null;
    }

    try {
        const parsed = JSON.parse(textDecoder.decode(payload)) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object") {
            return null;
        }

        const version =
            typeof parsed.version === "number" && Number.isInteger(parsed.version) && parsed.version >= 1
                ? parsed.version
                : VIDEO_PROTOCOL_VERSION;

        const encode = sanitizeCodecList(parsed.encode);
        const decode = sanitizeCodecList(parsed.decode);
        if (decode.length === 0) {
            return null;
        }

        const maxWidth =
            typeof parsed.maxWidth === "number" && Number.isFinite(parsed.maxWidth)
                ? Math.max(320, Math.min(3840, Math.round(parsed.maxWidth)))
                : DEFAULT_MAX_WIDTH;
        const maxHeight =
            typeof parsed.maxHeight === "number" && Number.isFinite(parsed.maxHeight)
                ? Math.max(240, Math.min(2160, Math.round(parsed.maxHeight)))
                : DEFAULT_MAX_HEIGHT;
        const maxBitrate =
            typeof parsed.maxBitrate === "number" && Number.isFinite(parsed.maxBitrate)
                ? Math.max(MIN_VIDEO_BITRATE, Math.min(MAX_VIDEO_BITRATE, Math.round(parsed.maxBitrate)))
                : DEFAULT_MAX_BITRATE;

        return {
            version,
            encode: encode.length > 0 ? encode : ["mse"],
            decode,
            maxWidth,
            maxHeight,
            maxBitrate,
            legacy: false,
        };
    } catch {
        return null;
    }
}

export function defaultVideoConfig(reason = "default"): NegotiatedVideoConfig {
    return {
        version: VIDEO_PROTOCOL_VERSION,
        mode: "webcodecs",
        codec: "vp9",
        commonDecodeCodecs: ["vp9", "h264", "vp8", "av1", "mse"],
        maxWidth: DEFAULT_MAX_WIDTH,
        maxHeight: DEFAULT_MAX_HEIGHT,
        maxBitrate: DEFAULT_MAX_BITRATE,
        reason,
    };
}

export function negotiateRoomVideoConfig(
    peers: Iterable<VideoCapabilities>,
    reason = "negotiated"
): NegotiatedVideoConfig {
    const list = Array.from(peers);
    if (list.length === 0) {
        return defaultVideoConfig(reason);
    }

    if (list.some((peer) => peer.legacy)) {
        return {
            version: VIDEO_PROTOCOL_VERSION,
            mode: "mse",
            codec: "mse",
            commonDecodeCodecs: ["mse"],
            maxWidth: DEFAULT_MAX_WIDTH,
            maxHeight: DEFAULT_MAX_HEIGHT,
            maxBitrate: 1_500_000,
            reason: "legacy-client-fallback",
        };
    }

    const commonDecodeCodecs = VIDEO_CODEC_PRIORITY.filter((codec) =>
        list.every((peer) => peer.decode.includes(codec))
    );
    const effectiveDecodeCodecs: VideoCodecName[] =
        commonDecodeCodecs.length > 0 ? commonDecodeCodecs : ["mse"];

    const selectedCodec =
        effectiveDecodeCodecs.find((codec) =>
            list.some((peer) => peer.encode.includes(codec))
        ) ?? effectiveDecodeCodecs[0];

    let maxWidth = DEFAULT_MAX_WIDTH;
    let maxHeight = DEFAULT_MAX_HEIGHT;
    let maxBitrate = DEFAULT_MAX_BITRATE;
    for (const peer of list) {
        if (typeof peer.maxWidth === "number") maxWidth = Math.min(maxWidth, peer.maxWidth);
        if (typeof peer.maxHeight === "number") maxHeight = Math.min(maxHeight, peer.maxHeight);
        if (typeof peer.maxBitrate === "number") maxBitrate = Math.min(maxBitrate, peer.maxBitrate);
    }

    const mode: VideoTransportMode = selectedCodec === "mse" ? "mse" : "webcodecs";

    return {
        version: VIDEO_PROTOCOL_VERSION,
        mode,
        codec: selectedCodec,
        commonDecodeCodecs: effectiveDecodeCodecs,
        maxWidth,
        maxHeight,
        maxBitrate,
        reason: mode === "mse" && reason === "negotiated" ? "mse-fallback" : reason,
    };
}

export function videoConfigsEqual(
    a: NegotiatedVideoConfig | null,
    b: NegotiatedVideoConfig | null
): boolean {
    if (!a || !b) return false;
    if (
        a.version !== b.version ||
        a.mode !== b.mode ||
        a.codec !== b.codec ||
        a.maxWidth !== b.maxWidth ||
        a.maxHeight !== b.maxHeight ||
        a.maxBitrate !== b.maxBitrate ||
        a.commonDecodeCodecs.length !== b.commonDecodeCodecs.length
    ) {
        return false;
    }
    return a.commonDecodeCodecs.every((c, idx) => c === b.commonDecodeCodecs[idx]);
}

export function encodeVideoConfigMessage(config: NegotiatedVideoConfig): Uint8Array {
    const payload = textEncoder.encode(JSON.stringify(config));
    const message = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH + payload.byteLength);
    message[USER_ID_LENGTH] = STREAM_TYPES.VIDEO_CONFIG;
    message.set(payload, USER_ID_LENGTH + STREAM_TYPE_LENGTH);
    return message;
}

export function encodeKeyframeRequestMessage(requesterUserId: string): Uint8Array {
    const message = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH);
    message.set(textEncoder.encode(requesterUserId));
    message[USER_ID_LENGTH] = STREAM_TYPES.VIDEO_KEYFRAME_REQUEST;
    return message;
}
