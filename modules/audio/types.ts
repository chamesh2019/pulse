import { AUDIO_CODEC_IDS, AUDIO_PROTOCOL_VERSION } from '@/components/constants';

export type AudioCodecName = 'opus' | 'adpcm-ima' | 'pcm-int16';
export type AudioCodecId = (typeof AUDIO_CODEC_IDS)[keyof typeof AUDIO_CODEC_IDS];

export const CODEC_PRIORITY: readonly AudioCodecName[] = [
    'opus',
    'adpcm-ima',
    'pcm-int16',
];

export interface AudioCapabilities {
    version: number;
    encode: AudioCodecName[];
    decode: AudioCodecName[];
    preferredSampleRate: number;
    frameDurationMs: number;
    maxBitrate: number;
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

export interface AudioFramePacket {
    version: number;
    codecId: AudioCodecId;
    flags: number;
    channels: number;
    sequence: number;
    timestampMs: number;
    sampleRate: number;
    sampleCount: number;
    payload: Uint8Array;
}

export interface EncodedAudioOutput {
    codecId: AudioCodecId;
    flags: number;
    channels: number;
    sampleRate: number;
    sampleCount: number;
    payload: Uint8Array;
}

export interface AudioStatsSnapshot {
    activeCodec: AudioCodecName;
    useLegacyPcm: boolean;
    negotiatedReason: string;
    sampleRate: number;
    frameDurationMs: number;
    txKbps: number;
    rxKbps: number;
    estimatedSavingsPct: number;
    txFrames: number;
    rxFrames: number;
    droppedBackpressureFrames: number;
    lostFrames: number;
    concealedFrames: number;
    droppedOutOfOrderFrames: number;
    decodeErrors: number;
}

export const PCM_BASELINE_KBPS = (44100 * 16) / 1000; // 705.6 kbps

export function codecNameToId(name: AudioCodecName): AudioCodecId {
    switch (name) {
        case 'opus':
            return AUDIO_CODEC_IDS.OPUS;
        case 'adpcm-ima':
            return AUDIO_CODEC_IDS.ADPCM_IMA;
        case 'pcm-int16':
        default:
            return AUDIO_CODEC_IDS.PCM_INT16;
    }
}

export function codecIdToName(id: number): AudioCodecName | null {
    switch (id) {
        case AUDIO_CODEC_IDS.PCM_INT16:
            return 'pcm-int16';
        case AUDIO_CODEC_IDS.OPUS:
            return 'opus';
        case AUDIO_CODEC_IDS.ADPCM_IMA:
            return 'adpcm-ima';
        default:
            return null;
    }
}

export function selectLocalEncodeCodec(
    localCaps: AudioCapabilities,
    roomConfig: NegotiatedAudioConfig
): AudioCodecName {
    if (roomConfig.useLegacyPcm) {
        return 'pcm-int16';
    }
    if (
        localCaps.encode.includes(roomConfig.codec) &&
        roomConfig.commonDecodeCodecs.includes(roomConfig.codec)
    ) {
        return roomConfig.codec;
    }
    for (const codec of CODEC_PRIORITY) {
        if (
            localCaps.encode.includes(codec) &&
            roomConfig.commonDecodeCodecs.includes(codec)
        ) {
            return codec;
        }
    }
    return 'pcm-int16';
}

export function defaultFallbackAudioConfig(): NegotiatedAudioConfig {
    return {
        version: AUDIO_PROTOCOL_VERSION,
        codec: 'adpcm-ima',
        commonDecodeCodecs: ['adpcm-ima', 'pcm-int16'],
        sampleRate: 16000,
        channels: 1,
        bitrate: 64000,
        frameDurationMs: 20,
        useLegacyPcm: false,
        reason: 'local-default',
    };
}
