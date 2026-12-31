import { VIDEO_PROTOCOL_VERSION } from '@/components/constants';
import {
    getWebCodecsCodecString,
    VideoCapabilities,
    VideoCodecName,
    WEBCODECS_VIDEO_CODECS,
    WebCodecsVideoCodecName,
} from './types';

export interface VideoWebCodecsEnv {
    VideoEncoder?: typeof VideoEncoder;
    VideoDecoder?: typeof VideoDecoder;
    VideoFrame?: typeof VideoFrame;
    EncodedVideoChunk?: typeof EncodedVideoChunk;
}

export interface DetectedVideoCapabilities {
    capabilities: VideoCapabilities;
    h264AnnexB: boolean;
}

export const PROBE_WIDTH = 1920;
export const PROBE_HEIGHT = 1080;
export const DEFAULT_MAX_VIDEO_BITRATE = 2_500_000;

export function buildVideoEncoderConfig(
    codec: WebCodecsVideoCodecName,
    options: {
        width: number;
        height: number;
        bitrate: number;
        framerate: number;
        h264AnnexB?: boolean;
        hardwareAcceleration?: HardwareAcceleration;
    }
): VideoEncoderConfig {
    const config: VideoEncoderConfig = {
        codec: getWebCodecsCodecString(codec),
        width: options.width,
        height: options.height,
        bitrate: options.bitrate,
        framerate: options.framerate,
        latencyMode: 'realtime',
        bitrateMode: 'variable',
        hardwareAcceleration: options.hardwareAcceleration ?? 'prefer-hardware',
    };

    if (codec === 'h264' && options.h264AnnexB) {
        (config as VideoEncoderConfig & { avc?: { format: 'annexb' | 'avc' } }).avc = {
            format: 'annexb',
        };
    }

    return config;
}

export function buildVideoDecoderConfig(
    codec: WebCodecsVideoCodecName,
    options: {
        width: number;
        height: number;
        description?: Uint8Array | null;
    }
): VideoDecoderConfig {
    const config: VideoDecoderConfig = {
        codec: getWebCodecsCodecString(codec),
        codedWidth: options.width,
        codedHeight: options.height,
        optimizeForLatency: true,
    };

    if (options.description && options.description.byteLength > 0) {
        config.description = options.description;
    }

    return config;
}

function resolveEnv(env?: VideoWebCodecsEnv): VideoWebCodecsEnv {
    if (env) return env;
    if (typeof globalThis === 'undefined') return {};
    return {
        VideoEncoder: globalThis.VideoEncoder,
        VideoDecoder: globalThis.VideoDecoder,
        VideoFrame: globalThis.VideoFrame,
        EncodedVideoChunk: globalThis.EncodedVideoChunk,
    };
}

export async function detectVideoCapabilities(
    env?: VideoWebCodecsEnv
): Promise<DetectedVideoCapabilities> {
    const resolved = resolveEnv(env);
    const encode: VideoCodecName[] = [];
    const decode: VideoCodecName[] = [];
    let h264AnnexB = false;

    const hasMediaTypes =
        typeof resolved.VideoFrame !== 'undefined' &&
        typeof resolved.EncodedVideoChunk !== 'undefined';

    if (
        hasMediaTypes &&
        resolved.VideoEncoder &&
        typeof resolved.VideoEncoder.isConfigSupported === 'function'
    ) {
        for (const codec of WEBCODECS_VIDEO_CODECS) {
            let supported = false;

            if (codec === 'h264') {
                try {
                    const annexB = await resolved.VideoEncoder.isConfigSupported(
                        buildVideoEncoderConfig('h264', {
                            width: PROBE_WIDTH,
                            height: PROBE_HEIGHT,
                            bitrate: 1_500_000,
                            framerate: 15,
                            h264AnnexB: true,
                        })
                    );
                    if (annexB?.supported) {
                        supported = true;
                        h264AnnexB = true;
                    }
                } catch {
                    // Try default avc format below
                }
            }

            if (!supported) {
                try {
                    const res = await resolved.VideoEncoder.isConfigSupported(
                        buildVideoEncoderConfig(codec, {
                            width: PROBE_WIDTH,
                            height: PROBE_HEIGHT,
                            bitrate: 1_500_000,
                            framerate: 15,
                            hardwareAcceleration: 'no-preference',
                        })
                    );
                    if (res?.supported) {
                        supported = true;
                    }
                } catch {
                    // Unsupported codec
                }
            }

            if (supported) {
                encode.push(codec);
            }
        }
    }

    if (
        hasMediaTypes &&
        resolved.VideoDecoder &&
        typeof resolved.VideoDecoder.isConfigSupported === 'function'
    ) {
        for (const codec of WEBCODECS_VIDEO_CODECS) {
            try {
                const res = await resolved.VideoDecoder.isConfigSupported(
                    buildVideoDecoderConfig(codec, {
                        width: PROBE_WIDTH,
                        height: PROBE_HEIGHT,
                    })
                );
                if (res?.supported) {
                    decode.push(codec);
                }
            } catch {
                // Unsupported codec
            }
        }
    }

    // MSE MediaRecorder fallback is always retained as last-resort option
    encode.push('mse');
    decode.push('mse');

    return {
        capabilities: {
            version: VIDEO_PROTOCOL_VERSION,
            encode,
            decode,
            maxWidth: PROBE_WIDTH,
            maxHeight: PROBE_HEIGHT,
            maxBitrate: DEFAULT_MAX_VIDEO_BITRATE,
        },
        h264AnnexB,
    };
}

export function removeVideoCodecFromCapabilities(
    caps: VideoCapabilities,
    codec: VideoCodecName,
    direction: 'encode' | 'decode' | 'both' = 'both'
): VideoCapabilities {
    if (codec === 'mse') return caps;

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
        encode: nextEncode.length > 0 ? nextEncode : ['mse'],
        decode: nextDecode.length > 0 ? nextDecode : ['mse'],
    };
}
