import { AUDIO_PROTOCOL_VERSION } from '@/components/constants';
import { AudioCapabilities, AudioCodecName } from './types';

export interface WebCodecsEnv {
    AudioEncoder?: typeof AudioEncoder;
    AudioDecoder?: typeof AudioDecoder;
    AudioData?: typeof AudioData;
    EncodedAudioChunk?: typeof EncodedAudioChunk;
}

export interface DetectedAudioCapabilities {
    capabilities: AudioCapabilities;
    opusExtendedOptions: boolean;
}

export const DEFAULT_SAMPLE_RATE = 48000;
export const DEFAULT_FRAME_DURATION_MS = 20;
export const DEFAULT_OPUS_BITRATE = 32000;

export function getOpusExtendedEncoderConfig(
    sampleRate = DEFAULT_SAMPLE_RATE,
    channels = 1,
    bitrate = DEFAULT_OPUS_BITRATE,
    frameDurationMs = DEFAULT_FRAME_DURATION_MS
): AudioEncoderConfig {
    return {
        codec: 'opus',
        sampleRate,
        numberOfChannels: channels,
        bitrate,
        opus: {
            application: 'voip',
            frameDuration: frameDurationMs * 1000,
            usedtx: true,
            useinbandfec: true,
        },
    } as AudioEncoderConfig;
}

export function getOpusMinimalEncoderConfig(
    sampleRate = DEFAULT_SAMPLE_RATE,
    channels = 1,
    bitrate = DEFAULT_OPUS_BITRATE
): AudioEncoderConfig {
    return {
        codec: 'opus',
        sampleRate,
        numberOfChannels: channels,
        bitrate,
    };
}

export function getOpusDecoderConfig(
    sampleRate = DEFAULT_SAMPLE_RATE,
    channels = 1
): AudioDecoderConfig {
    return {
        codec: 'opus',
        sampleRate,
        numberOfChannels: channels,
    };
}

function resolveEnv(env?: WebCodecsEnv): WebCodecsEnv {
    if (env) return env;
    if (typeof globalThis === 'undefined') return {};
    return {
        AudioEncoder: globalThis.AudioEncoder,
        AudioDecoder: globalThis.AudioDecoder,
        AudioData: globalThis.AudioData,
        EncodedAudioChunk: globalThis.EncodedAudioChunk,
    };
}

export async function detectAudioCapabilities(
    env?: WebCodecsEnv
): Promise<DetectedAudioCapabilities> {
    const resolved = resolveEnv(env);
    const encode: AudioCodecName[] = [];
    const decode: AudioCodecName[] = [];
    let opusExtendedOptions = false;

    const hasMediaTypes =
        typeof resolved.AudioData !== 'undefined' &&
        typeof resolved.EncodedAudioChunk !== 'undefined';

    if (
        hasMediaTypes &&
        resolved.AudioEncoder &&
        typeof resolved.AudioEncoder.isConfigSupported === 'function'
    ) {
        try {
            const fullSupport = await resolved.AudioEncoder.isConfigSupported(
                getOpusExtendedEncoderConfig()
            );
            if (fullSupport?.supported) {
                encode.push('opus');
                opusExtendedOptions = true;
            }
        } catch {
            // Fall through to minimal config probe
        }

        if (!encode.includes('opus')) {
            try {
                const minimalSupport = await resolved.AudioEncoder.isConfigSupported(
                    getOpusMinimalEncoderConfig()
                );
                if (minimalSupport?.supported) {
                    encode.push('opus');
                }
            } catch {
                // Opus encode unsupported
            }
        }
    }

    if (
        hasMediaTypes &&
        resolved.AudioDecoder &&
        typeof resolved.AudioDecoder.isConfigSupported === 'function'
    ) {
        try {
            const decSupport = await resolved.AudioDecoder.isConfigSupported(
                getOpusDecoderConfig()
            );
            if (decSupport?.supported) {
                decode.push('opus');
            }
        } catch {
            // Opus decode unsupported
        }
    }

    // Pure-TS IMA-ADPCM and PCM are universally supported in every JS runtime
    encode.push('adpcm-ima', 'pcm-int16');
    decode.push('adpcm-ima', 'pcm-int16');

    return {
        capabilities: {
            version: AUDIO_PROTOCOL_VERSION,
            encode,
            decode,
            preferredSampleRate: encode.includes('opus') ? DEFAULT_SAMPLE_RATE : 16000,
            frameDurationMs: DEFAULT_FRAME_DURATION_MS,
            maxBitrate: DEFAULT_OPUS_BITRATE,
        },
        opusExtendedOptions,
    };
}

export function removeCodecFromCapabilities(
    caps: AudioCapabilities,
    codec: AudioCodecName,
    direction: 'encode' | 'decode' | 'both' = 'both'
): AudioCapabilities {
    if (codec === 'pcm-int16') {
        return caps; // Always retain PCM as ultimate fallback
    }

    const nextEncode =
        direction === 'encode' || direction === 'both'
            ? caps.encode.filter((c) => c !== codec)
            : [...caps.encode];

    const nextDecode =
        direction === 'decode' || direction === 'both'
            ? caps.decode.filter((c) => c !== codec)
            : [...caps.decode];

    return {
        ...caps,
        encode: nextEncode.length > 0 ? nextEncode : ['pcm-int16'],
        decode: nextDecode.length > 0 ? nextDecode : ['pcm-int16'],
    };
}
