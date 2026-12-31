import { VIDEO_FRAME_FLAGS } from '@/components/constants';
import { sequenceDelta } from '@/modules/audio/framing';
import { buildVideoDecoderConfig, VideoWebCodecsEnv } from './capabilities';
import {
    VideoFramePacket,
    videoCodecIdToName,
    WebCodecsVideoCodecName,
} from './types';

export interface VideoFrameSink {
    onFrame(
        frame: VideoFrame,
        meta: { width: number; height: number; codec: WebCodecsVideoCodecName }
    ): void;
    clear?(): void;
}

export interface VideoReceiverStats {
    activeCodec: WebCodecsVideoCodecName | null;
    width: number;
    height: number;
    rxFrames: number;
    rxBytes: number;
    droppedOutOfOrderFrames: number;
    droppedAwaitingKeyframeFrames: number;
    keyframeRequests: number;
    decodeErrors: number;
}

export interface WebCodecsVideoReceiverOptions {
    sink: VideoFrameSink;
    onRequestKeyframe?: () => void;
    onCodecFailure?: (codec: WebCodecsVideoCodecName, error: Error) => void;
    keyframeRequestCooldownMs?: number;
    now?: () => number;
    env?: VideoWebCodecsEnv;
}

const MAX_CONSECUTIVE_DECODE_ERRORS = 3;
const MAX_DECODER_QUEUE_SIZE = 8;

function descriptionsEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
    if (a === b) return true;
    if (!a || !b || a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

export class WebCodecsVideoReceiver {
    private readonly sink: VideoFrameSink;
    private readonly onRequestKeyframe?: () => void;
    private readonly onCodecFailure?: (codec: WebCodecsVideoCodecName, error: Error) => void;
    private readonly keyframeCooldownMs: number;
    private readonly now: () => number;
    private readonly env: VideoWebCodecsEnv;

    private decoder: VideoDecoder | null = null;
    private activeCodec: WebCodecsVideoCodecName | null = null;
    private activeWidth = 0;
    private activeHeight = 0;
    private activeDescription: Uint8Array | null = null;

    private hasSeq = false;
    private lastSeq = 0;
    private awaitingKeyframe = true;
    private lastKeyframeRequestAtMs = -Infinity;
    private consecutiveErrors = 0;
    private reportedFailedCodecs = new Set<WebCodecsVideoCodecName>();

    private rxFrames = 0;
    private rxBytes = 0;
    private droppedOutOfOrderFrames = 0;
    private droppedAwaitingKeyframeFrames = 0;
    private keyframeRequests = 0;
    private decodeErrors = 0;
    private closed = false;

    constructor(options: WebCodecsVideoReceiverOptions) {
        this.sink = options.sink;
        this.onRequestKeyframe = options.onRequestKeyframe;
        this.onCodecFailure = options.onCodecFailure;
        this.keyframeCooldownMs = options.keyframeRequestCooldownMs ?? 1500;
        this.now = options.now ?? (() => Date.now());
        this.env = options.env ?? {
            VideoDecoder: typeof globalThis !== 'undefined' ? globalThis.VideoDecoder : undefined,
            EncodedVideoChunk:
                typeof globalThis !== 'undefined' ? globalThis.EncodedVideoChunk : undefined,
        };
    }

    private triggerKeyframeRequest(): void {
        const currentMs = this.now();
        if (currentMs - this.lastKeyframeRequestAtMs < this.keyframeCooldownMs) {
            return;
        }
        this.lastKeyframeRequestAtMs = currentMs;
        this.keyframeRequests++;
        this.onRequestKeyframe?.();
    }

    private handleDecodeError(codec: WebCodecsVideoCodecName, err: Error): void {
        this.decodeErrors++;
        this.consecutiveErrors++;
        this.awaitingKeyframe = true;

        // Tear down errored decoder so next keyframe rebuilds cleanly
        try {
            if (this.decoder && this.decoder.state !== 'closed') {
                this.decoder.close();
            }
        } catch {
            // Ignore
        }
        this.decoder = null;

        this.triggerKeyframeRequest();

        if (
            this.consecutiveErrors >= MAX_CONSECUTIVE_DECODE_ERRORS &&
            !this.reportedFailedCodecs.has(codec)
        ) {
            this.reportedFailedCodecs.add(codec);
            this.onCodecFailure?.(codec, err);
        }
    }

    private ensureDecoder(
        codec: WebCodecsVideoCodecName,
        width: number,
        height: number,
        description: Uint8Array | null
    ): boolean {
        if (!this.env.VideoDecoder || !this.env.EncodedVideoChunk) {
            this.handleDecodeError(codec, new Error('WebCodecs VideoDecoder is unavailable'));
            return false;
        }

        const effectiveDesc = description ?? this.activeDescription;
        const needsReconfigure =
            !this.decoder ||
            this.decoder.state !== 'configured' ||
            this.activeCodec !== codec ||
            this.activeWidth !== width ||
            this.activeHeight !== height ||
            (description !== null && !descriptionsEqual(description, this.activeDescription));

        if (!needsReconfigure) {
            return true;
        }

        try {
            if (this.decoder && this.decoder.state !== 'closed') {
                this.decoder.close();
            }
        } catch {
            // Ignore
        }
        this.decoder = null;

        try {
            const decoder = new this.env.VideoDecoder({
                output: (videoFrame) => {
                    if (this.closed) {
                        videoFrame.close();
                        return;
                    }
                    this.consecutiveErrors = 0;
                    this.sink.onFrame(videoFrame, {
                        width: videoFrame.displayWidth || width,
                        height: videoFrame.displayHeight || height,
                        codec,
                    });
                },
                error: (err) => {
                    this.handleDecodeError(
                        codec,
                        err instanceof Error ? err : new Error(String(err))
                    );
                },
            });

            decoder.configure(
                buildVideoDecoderConfig(codec, {
                    width,
                    height,
                    description: effectiveDesc,
                })
            );

            this.decoder = decoder;
            this.activeCodec = codec;
            this.activeWidth = width;
            this.activeHeight = height;
            this.activeDescription = effectiveDesc ? effectiveDesc.slice() : null;
            return true;
        } catch (err) {
            this.handleDecodeError(
                codec,
                err instanceof Error ? err : new Error(String(err))
            );
            return false;
        }
    }

    receiveFrame(frame: VideoFramePacket, rawByteLength = frame.payload.byteLength): void {
        if (this.closed) return;

        const codec = videoCodecIdToName(frame.codecId);
        if (!codec) {
            this.decodeErrors++;
            return;
        }

        const isKeyframe = (frame.flags & VIDEO_FRAME_FLAGS.KEYFRAME) !== 0;
        const streamChanged =
            this.activeCodec !== null &&
            (this.activeCodec !== codec ||
                this.activeWidth !== frame.width ||
                this.activeHeight !== frame.height);

        if (streamChanged) {
            this.awaitingKeyframe = true;
            this.hasSeq = false;
        }

        if (this.hasSeq) {
            const delta = sequenceDelta(this.lastSeq, frame.sequence);
            if (delta <= 0) {
                this.droppedOutOfOrderFrames++;
                return;
            }
            if (delta > 1 && !isKeyframe) {
                // Sequence gap detected -> wait for clean keyframe to avoid decoder corruption
                this.awaitingKeyframe = true;
                this.lastSeq = frame.sequence;
                this.droppedAwaitingKeyframeFrames++;
                this.triggerKeyframeRequest();
                return;
            }
        }

        this.lastSeq = frame.sequence;
        this.hasSeq = true;

        if (this.awaitingKeyframe && !isKeyframe) {
            this.droppedAwaitingKeyframeFrames++;
            this.triggerKeyframeRequest();
            return;
        }

        if (!this.ensureDecoder(codec, frame.width, frame.height, frame.description)) {
            return;
        }

        if (isKeyframe) {
            this.awaitingKeyframe = false;
        } else if (this.decoder && this.decoder.decodeQueueSize > MAX_DECODER_QUEUE_SIZE) {
            // Backpressure guard: prevent GPU decoder pool exhaustion on slow receivers
            this.awaitingKeyframe = true;
            this.droppedAwaitingKeyframeFrames++;
            this.triggerKeyframeRequest();
            return;
        }

        this.rxFrames++;
        this.rxBytes += rawByteLength;

        try {
            const chunk = new this.env.EncodedVideoChunk!({
                type: isKeyframe ? 'key' : 'delta',
                timestamp: frame.timestampMs * 1000,
                duration: frame.durationMs * 1000,
                data: frame.payload,
            });
            this.decoder!.decode(chunk);
        } catch (err) {
            this.handleDecodeError(
                codec,
                err instanceof Error ? err : new Error(String(err))
            );
        }
    }

    reset(): void {
        try {
            if (this.decoder && this.decoder.state !== 'closed') {
                this.decoder.close();
            }
        } catch {
            // Ignore
        }
        this.decoder = null;
        this.activeCodec = null;
        this.activeWidth = 0;
        this.activeHeight = 0;
        this.activeDescription = null;
        this.hasSeq = false;
        this.awaitingKeyframe = true;
        this.sink.clear?.();
    }

    getStats(): VideoReceiverStats {
        return {
            activeCodec: this.activeCodec,
            width: this.activeWidth,
            height: this.activeHeight,
            rxFrames: this.rxFrames,
            rxBytes: this.rxBytes,
            droppedOutOfOrderFrames: this.droppedOutOfOrderFrames,
            droppedAwaitingKeyframeFrames: this.droppedAwaitingKeyframeFrames,
            keyframeRequests: this.keyframeRequests,
            decodeErrors: this.decodeErrors,
        };
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.reset();
    }
}
