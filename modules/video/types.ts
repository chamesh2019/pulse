import { VIDEO_CODEC_IDS, VIDEO_PROTOCOL_VERSION } from '@/components/constants';

export type VideoCodecName = 'vp9' | 'h264' | 'vp8' | 'av1' | 'mse';
export type WebCodecsVideoCodecName = Exclude<VideoCodecName, 'mse'>;
export type VideoCodecId = (typeof VIDEO_CODEC_IDS)[keyof typeof VIDEO_CODEC_IDS];
export type VideoTransportMode = 'webcodecs' | 'mse';
export type VideoQualityPreset = 'text' | 'balance' | 'motion' | 'low';

export const VIDEO_CODEC_PRIORITY: readonly VideoCodecName[] = [
    'vp9',
    'h264',
    'vp8',
    'av1',
    'mse',
];

export const WEBCODECS_VIDEO_CODECS: readonly WebCodecsVideoCodecName[] = [
    'vp9',
    'h264',
    'vp8',
    'av1',
];

export interface VideoQualityProfile {
    id: VideoQualityPreset;
    label: string;
    maxWidth: number;
    maxHeight: number;
    maxFps: number;
    bitrate: number;
    contentHint: 'detail' | 'motion';
    keyframeIntervalMs: number;
}

export const VIDEO_QUALITY_PROFILES: Record<VideoQualityPreset, VideoQualityProfile> = {
    text: {
        id: 'text',
        label: 'Text / Code',
        maxWidth: 1920,
        maxHeight: 1080,
        maxFps: 10,
        bitrate: 1_000_000,
        contentHint: 'detail',
        keyframeIntervalMs: 4000,
    },
    balance: {
        id: 'balance',
        label: 'Balanced',
        maxWidth: 1920,
        maxHeight: 1080,
        maxFps: 15,
        bitrate: 1_500_000,
        contentHint: 'detail',
        keyframeIntervalMs: 3000,
    },
    motion: {
        id: 'motion',
        label: 'Smooth',
        maxWidth: 1920,
        maxHeight: 1080,
        maxFps: 30,
        bitrate: 2_500_000,
        contentHint: 'motion',
        keyframeIntervalMs: 2000,
    },
    low: {
        id: 'low',
        label: 'Low BW',
        maxWidth: 1280,
        maxHeight: 720,
        maxFps: 10,
        bitrate: 600_000,
        contentHint: 'detail',
        keyframeIntervalMs: 4000,
    },
};

export interface VideoCapabilities {
    version: number;
    encode: VideoCodecName[];
    decode: VideoCodecName[];
    maxWidth: number;
    maxHeight: number;
    maxBitrate: number;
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

export interface VideoFramePacket {
    version: number;
    codecId: VideoCodecId;
    flags: number;
    sequence: number;
    timestampMs: number;
    width: number;
    height: number;
    frameRate: number;
    durationMs: number;
    description: Uint8Array | null;
    payload: Uint8Array;
}

export interface VideoStatsSnapshot {
    mode: VideoTransportMode;
    codec: VideoCodecName;
    reason: string;
    width: number;
    height: number;
    fps: number;
    txKbps: number;
    rxKbps: number;
    txFrames: number;
    rxFrames: number;
    skippedStaticFrames: number;
    droppedBackpressureFrames: number;
    droppedOutOfOrderFrames: number;
    keyframeRequests: number;
    decodeErrors: number;
    usingDedicatedChannel: boolean;
}

export function videoCodecNameToId(name: WebCodecsVideoCodecName): VideoCodecId {
    switch (name) {
        case 'vp9':
            return VIDEO_CODEC_IDS.VP9;
        case 'h264':
            return VIDEO_CODEC_IDS.H264;
        case 'vp8':
            return VIDEO_CODEC_IDS.VP8;
        case 'av1':
            return VIDEO_CODEC_IDS.AV1;
    }
}

export function videoCodecIdToName(id: number): WebCodecsVideoCodecName | null {
    switch (id) {
        case VIDEO_CODEC_IDS.VP9:
            return 'vp9';
        case VIDEO_CODEC_IDS.H264:
            return 'h264';
        case VIDEO_CODEC_IDS.VP8:
            return 'vp8';
        case VIDEO_CODEC_IDS.AV1:
            return 'av1';
        default:
            return null;
    }
}

export function getWebCodecsCodecString(name: WebCodecsVideoCodecName): string {
    switch (name) {
        case 'vp9':
            // Profile 0, Level 4.1 (up to 1080p60/2K), 8-bit
            return 'vp09.00.41.08';
        case 'h264':
            // Constrained Baseline Level 4.2 (1080p60, universal HW acceleration)
            return 'avc1.42002a';
        case 'vp8':
            return 'vp8';
        case 'av1':
            // Main profile, Level 4.0 (1080p60), 8-bit
            return 'av01.0.08M.08';
    }
}

export function selectLocalVideoEncodeCodec(
    localCaps: VideoCapabilities,
    roomConfig: NegotiatedVideoConfig
): VideoCodecName {
    if (roomConfig.mode === 'mse') {
        return 'mse';
    }
    if (
        roomConfig.codec !== 'mse' &&
        localCaps.encode.includes(roomConfig.codec) &&
        roomConfig.commonDecodeCodecs.includes(roomConfig.codec)
    ) {
        return roomConfig.codec;
    }
    for (const codec of VIDEO_CODEC_PRIORITY) {
        if (
            localCaps.encode.includes(codec) &&
            roomConfig.commonDecodeCodecs.includes(codec)
        ) {
            return codec;
        }
    }
    return 'mse';
}

export function defaultFallbackVideoConfig(): NegotiatedVideoConfig {
    return {
        version: VIDEO_PROTOCOL_VERSION,
        mode: 'mse',
        codec: 'mse',
        commonDecodeCodecs: ['mse'],
        maxWidth: 1920,
        maxHeight: 1080,
        maxBitrate: 1_500_000,
        reason: 'local-default',
    };
}
