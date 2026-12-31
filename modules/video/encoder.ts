import { VIDEO_FRAME_FLAGS, VIDEO_PROTOCOL_VERSION } from '@/components/constants';
import { buildVideoEncoderConfig, VideoWebCodecsEnv } from './capabilities';
import {
    VideoFramePacket,
    videoCodecNameToId,
    VideoQualityProfile,
    WebCodecsVideoCodecName,
} from './types';

export interface WebCodecsVideoEncoderOptions {
    codec: WebCodecsVideoCodecName;
    profile: VideoQualityProfile;
    maxBitrate?: number;
    h264AnnexB?: boolean;
    onEncoded: (frame: VideoFramePacket) => void;
    onError: (err: Error) => void;
    env?: VideoWebCodecsEnv;
}

const MAX_ENCODER_QUEUE = 3;

export function fitEvenDimensions(
    srcWidth: number,
    srcHeight: number,
    maxWidth: number,
    maxHeight: number
): { width: number; height: number } {
    let w = Math.max(16, srcWidth);
    let h = Math.max(16, srcHeight);

    const scale = Math.min(1, maxWidth / w, maxHeight / h);
    w = Math.round(w * scale);
    h = Math.round(h * scale);

    // Hardware encoders (H.264/VP9/AV1) require even dimensions
    w = Math.max(16, w & ~1);
    h = Math.max(16, h & ~1);
    return { width: w, height: h };
}

function toDescriptionBytes(description: BufferSource | undefined): Uint8Array | null {
    if (!description) return null;
    if (description instanceof Uint8Array) return description.slice();
    if (ArrayBuffer.isView(description)) {
        return new Uint8Array(
            description.buffer,
            description.byteOffset,
            description.byteLength
        ).slice();
    }
    return new Uint8Array(description).slice();
}

export class WebCodecsVideoEncoder {
    readonly codec: WebCodecsVideoCodecName;
    private readonly codecId;
    private readonly env: VideoWebCodecsEnv;
    private readonly h264AnnexB: boolean;
    private readonly onEncoded: (frame: VideoFramePacket) => void;
    private readonly onError: (err: Error) => void;

    private profile: VideoQualityProfile;
    private maxBitrate: number;
    private encoder: VideoEncoder | null = null;
    private configuredWidth = 0;
    private configuredHeight = 0;
    private configuredBitrate = 0;
    private configuredFps = 0;
    private latestDescription: Uint8Array | null = null;

    private sequence = 0;
    private baseTimestampUs: number | null = null;
    private lastTimestampMs = 0;
    private forceNextKeyframe = true;
    private configChangedPending = true;
    private lastKeyframeAtMs = -Infinity;
    private droppedQueueFrames = 0;
    private closed = false;

    constructor(options: WebCodecsVideoEncoderOptions) {
        this.codec = options.codec;
        this.codecId = videoCodecNameToId(options.codec);
        this.profile = options.profile;
        this.maxBitrate = options.maxBitrate ?? options.profile.bitrate;
        this.h264AnnexB = Boolean(options.h264AnnexB);
        this.onEncoded = options.onEncoded;
        this.onError = options.onError;
        this.env = options.env ?? {
            VideoEncoder: typeof globalThis !== 'undefined' ? globalThis.VideoEncoder : undefined,
        };

        if (!this.env.VideoEncoder) {
            throw new Error('WebCodecs VideoEncoder is unavailable');
        }
    }

    private ensureConfigured(width: number, height: number): boolean {
        const targetBitrate = Math.min(this.profile.bitrate, this.maxBitrate);
        const targetFps = this.profile.maxFps;

        if (
            this.encoder &&
            this.encoder.state === 'configured' &&
            this.configuredWidth === width &&
            this.configuredHeight === height &&
            this.configuredBitrate === targetBitrate &&
            this.configuredFps === targetFps
        ) {
            return true;
        }

        const dimensionsChanged =
            this.configuredWidth !== width || this.configuredHeight !== height;

        if (!this.encoder || this.encoder.state === 'closed') {
            this.encoder = new this.env.VideoEncoder!({
                output: (chunk, metadata) => {
                    if (this.closed) return;
                    const payload = new Uint8Array(chunk.byteLength);
                    chunk.copyTo(payload);

                    const isKey = chunk.type === 'key';
                    const metaDesc = toDescriptionBytes(
                        metadata?.decoderConfig?.description as BufferSource | undefined
                    );
                    if (metaDesc) {
                        this.latestDescription = metaDesc;
                    }

                    // Attach codec description on keyframes so late joiners can configure VideoDecoder
                    const attachedDesc = isKey ? this.latestDescription : null;

                    let flags: number = VIDEO_FRAME_FLAGS.NONE;
                    if (isKey) flags |= VIDEO_FRAME_FLAGS.KEYFRAME;
                    if (attachedDesc && attachedDesc.byteLength > 0) {
                        flags |= VIDEO_FRAME_FLAGS.HAS_DESCRIPTION;
                    }
                    if (this.configChangedPending) {
                        flags |= VIDEO_FRAME_FLAGS.CONFIG_CHANGE;
                        this.configChangedPending = false;
                    }

                    const seq = this.sequence;
                    this.sequence = (this.sequence + 1) & 0xffff;
                    if (this.baseTimestampUs === null) {
                        this.baseTimestampUs = chunk.timestamp;
                    }
                    const rawDeltaMs = Math.max(
                        0,
                        Math.round((chunk.timestamp - this.baseTimestampUs) / 1000)
                    );
                    const timestampMs =
                        (rawDeltaMs >= this.lastTimestampMs ? rawDeltaMs : this.lastTimestampMs + 1) >>>
                        0;
                    this.lastTimestampMs = timestampMs;
                    const durationMs =
                        chunk.duration && chunk.duration > 0
                            ? Math.round(chunk.duration / 1000)
                            : Math.round(1000 / Math.max(1, this.configuredFps));

                    this.onEncoded({
                        version: VIDEO_PROTOCOL_VERSION,
                        codecId: this.codecId,
                        flags,
                        sequence: seq,
                        timestampMs,
                        width: this.configuredWidth,
                        height: this.configuredHeight,
                        frameRate: this.configuredFps,
                        durationMs,
                        description: attachedDesc,
                        payload,
                    });
                },
                error: (err) => {
                    this.onError(err instanceof Error ? err : new Error(String(err)));
                },
            });
        }

        const config = buildVideoEncoderConfig(this.codec, {
            width,
            height,
            bitrate: targetBitrate,
            framerate: targetFps,
            h264AnnexB: this.h264AnnexB,
        });

        try {
            if (dimensionsChanged && this.encoder.state === 'configured') {
                // Flush/discard stale queued frames from old dimensions before reconfiguring
                this.encoder.reset();
            }
            this.encoder.configure(config);
            this.configuredWidth = width;
            this.configuredHeight = height;
            this.configuredBitrate = targetBitrate;
            this.configuredFps = targetFps;
            if (dimensionsChanged) {
                this.latestDescription = null;
                this.forceNextKeyframe = true;
                this.configChangedPending = true;
            }
            return true;
        } catch (err) {
            this.onError(err instanceof Error ? err : new Error(String(err)));
            return false;
        }
    }

    updateProfile(profile: VideoQualityProfile, maxBitrate?: number): void {
        this.profile = profile;
        if (typeof maxBitrate === 'number') {
            this.maxBitrate = maxBitrate;
        }
        this.forceNextKeyframe = true;
    }

    requestKeyframe(): void {
        this.forceNextKeyframe = true;
    }

    get hasPendingKeyframe(): boolean {
        return this.forceNextKeyframe;
    }

    get droppedDueToQueue(): number {
        return this.droppedQueueFrames;
    }

    /**
     * Encodes a VideoFrame. Caller remains responsible for closing `frame`
     * (or passing ownership carefully); this method never leaves references behind.
     */
    encodeFrame(frame: VideoFrame, nowMs: number): boolean {
        if (this.closed) return false;

        const srcW = frame.displayWidth || frame.codedWidth;
        const srcH = frame.displayHeight || frame.codedHeight;
        const { width, height } = fitEvenDimensions(
            srcW,
            srcH,
            this.profile.maxWidth,
            this.profile.maxHeight
        );

        if (!this.ensureConfigured(width, height) || !this.encoder) {
            return false;
        }

        if (this.encoder.encodeQueueSize > MAX_ENCODER_QUEUE) {
            this.droppedQueueFrames++;
            this.forceNextKeyframe = true;
            return false;
        }

        const keyframeIntervalElapsed =
            nowMs - this.lastKeyframeAtMs >= this.profile.keyframeIntervalMs;
        const keyFrame = this.forceNextKeyframe || keyframeIntervalElapsed;

        try {
            this.encoder.encode(frame, { keyFrame });
            if (keyFrame) {
                this.forceNextKeyframe = false;
                this.lastKeyframeAtMs = nowMs;
            }
            return true;
        } catch (err) {
            this.onError(err instanceof Error ? err : new Error(String(err)));
            return false;
        }
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        try {
            if (this.encoder && this.encoder.state !== 'closed') {
                this.encoder.close();
            }
        } catch {
            // Ignore close errors
        }
        this.encoder = null;
    }
}
