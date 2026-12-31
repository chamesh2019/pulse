import { useState, useRef, useCallback, useEffect } from 'react';
import {
    MAX_VIDEO_DELTA_BUFFERED_BYTES,
    MAX_VIDEO_KEYFRAME_BUFFERED_BYTES,
    VIDEO_FRAME_FLAGS,
    VIDEO_PROTOCOL_VERSION,
    VIDEO_RECOVERY_DRAIN_BYTES,
} from '@/components/constants';
import {
    detectVideoCapabilities,
    DetectedVideoCapabilities,
    removeVideoCodecFromCapabilities,
} from '@/modules/video/capabilities';
import { WebCodecsVideoEncoder } from '@/modules/video/encoder';
import {
    StaticFrameDetector,
    THUMBNAIL_HEIGHT,
    THUMBNAIL_WIDTH,
} from '@/modules/video/frameDiffer';
import { WebCodecsVideoReceiver } from '@/modules/video/receiver';
import {
    defaultFallbackVideoConfig,
    NegotiatedVideoConfig,
    selectLocalVideoEncodeCodec,
    VIDEO_QUALITY_PROFILES,
    VideoCapabilities,
    VideoCodecName,
    VideoFramePacket,
    VideoQualityPreset,
    VideoStatsSnapshot,
    WebCodecsVideoCodecName,
} from '@/modules/video/types';
import {
    createScreenShareMessage,
    createScreenShareStartMessage,
    createScreenShareStopMessage,
    createVideoFrameMessage,
} from '@/modules/protocol';

export type VideoQuality = VideoQualityPreset;

export interface UseScreenShareProps {
    userId: string;
    getIsVideoChannelConnected?: () => boolean;
    getVideoBufferedAmount?: () => number;
    onSendControl: (data: Uint8Array) => boolean;
    onSendVideo: (data: Uint8Array, isKeyframe?: boolean, reliable?: boolean) => boolean;
    onVideoCapabilitiesChanged?: (caps: VideoCapabilities) => void;
    onRequestKeyframe?: () => void;
    onLocalShareStart?: (mode: 'webcodecs' | 'mse', mimeType: string) => void;
    onLocalShareStop?: () => void;
    onLocalMseChunk?: (chunk: Uint8Array) => void;
    onRenderFrame?: (frame: VideoFrame) => void;
    onClearCanvas?: () => void;
    onScreenAudioTrack?: (track: MediaStreamTrack | null) => void;
    onError?: (message: string) => void;
}

const MSE_TIMESLICE_MS = 150;
const MAX_CONSECUTIVE_ENCODE_ERRORS = 3;

interface TrackProcessorConstructor {
    new (init: { track: MediaStreamTrack }): {
        readable: ReadableStream<VideoFrame>;
    };
}

export function useScreenShare({
    userId,
    getIsVideoChannelConnected,
    getVideoBufferedAmount,
    onSendControl,
    onSendVideo,
    onVideoCapabilitiesChanged,
    onRequestKeyframe,
    onLocalShareStart,
    onLocalShareStop,
    onLocalMseChunk,
    onRenderFrame,
    onClearCanvas,
    onScreenAudioTrack,
    onError,
}: UseScreenShareProps) {
    const [isSharing, setIsSharing] = useState(false);
    const [videoQuality, setVideoQualityState] = useState<VideoQualityPreset>('balance');
    const [shareSystemAudio, setShareSystemAudioState] = useState(true);
    const [videoStats, setVideoStats] = useState<VideoStatsSnapshot>(() => {
        const fallback = defaultFallbackVideoConfig();
        return {
            mode: fallback.mode,
            codec: fallback.codec,
            reason: fallback.reason,
            width: 0,
            height: 0,
            fps: 0,
            txKbps: 0,
            rxKbps: 0,
            txFrames: 0,
            rxFrames: 0,
            skippedStaticFrames: 0,
            droppedBackpressureFrames: 0,
            droppedOutOfOrderFrames: 0,
            keyframeRequests: 0,
            decodeErrors: 0,
            usingDedicatedChannel: false,
        };
    });

    // Callback refs to prevent stale closures inside long-lived capture loops
    const onSendControlRef = useRef(onSendControl);
    const onSendVideoRef = useRef(onSendVideo);
    const onVideoCapabilitiesChangedRef = useRef(onVideoCapabilitiesChanged);
    const onRequestKeyframeRef = useRef(onRequestKeyframe);
    const onLocalShareStartRef = useRef(onLocalShareStart);
    const onLocalShareStopRef = useRef(onLocalShareStop);
    const onLocalMseChunkRef = useRef(onLocalMseChunk);
    const onRenderFrameRef = useRef(onRenderFrame);
    const onClearCanvasRef = useRef(onClearCanvas);
    const onScreenAudioTrackRef = useRef(onScreenAudioTrack);
    const onErrorRef = useRef(onError);
    const getIsVideoChannelConnectedRef = useRef(getIsVideoChannelConnected);
    const getVideoBufferedAmountRef = useRef(getVideoBufferedAmount);

    useEffect(() => {
        onSendControlRef.current = onSendControl;
        onSendVideoRef.current = onSendVideo;
        onVideoCapabilitiesChangedRef.current = onVideoCapabilitiesChanged;
        onRequestKeyframeRef.current = onRequestKeyframe;
        onLocalShareStartRef.current = onLocalShareStart;
        onLocalShareStopRef.current = onLocalShareStop;
        onLocalMseChunkRef.current = onLocalMseChunk;
        onRenderFrameRef.current = onRenderFrame;
        onClearCanvasRef.current = onClearCanvas;
        onScreenAudioTrackRef.current = onScreenAudioTrack;
        onErrorRef.current = onError;
        getIsVideoChannelConnectedRef.current = getIsVideoChannelConnected;
        getVideoBufferedAmountRef.current = getVideoBufferedAmount;
    }, [
        onSendControl,
        onSendVideo,
        onVideoCapabilitiesChanged,
        onRequestKeyframe,
        onLocalShareStart,
        onLocalShareStop,
        onLocalMseChunk,
        onRenderFrame,
        onClearCanvas,
        onScreenAudioTrack,
        onError,
        getIsVideoChannelConnected,
        getVideoBufferedAmount,
    ]);

    // Capabilities & negotiated config refs
    const detectedCapsPromiseRef = useRef<Promise<DetectedVideoCapabilities> | null>(null);
    const localCapsRef = useRef<VideoCapabilities | null>(null);
    const h264AnnexBRef = useRef(false);
    const roomConfigRef = useRef<NegotiatedVideoConfig>(defaultFallbackVideoConfig());
    const hasReceivedServerConfigRef = useRef(false);
    const activeCodecRef = useRef<VideoCodecName>('mse');
    const activeStartMimeRef = useRef<string>('webcodecs:vp9');
    const qualityRef = useRef<VideoQualityPreset>('balance');
    const shareSystemAudioRef = useRef<boolean>(true);

    // Active capture pipeline refs
    const streamRef = useRef<MediaStream | null>(null);
    const mediaRecorderRef = useRef<MediaRecorder | null>(null);
    const webCodecsEncoderRef = useRef<WebCodecsVideoEncoder | null>(null);
    const captureAbortRef = useRef<AbortController | null>(null);
    const diffCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const diffCtxRef = useRef<CanvasRenderingContext2D | null>(null);
    const snapshotCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const snapshotCtxRef = useRef<CanvasRenderingContext2D | null>(null);
    const staticDetectorRef = useRef<StaticFrameDetector>(new StaticFrameDetector());
    const receiverRef = useRef<WebCodecsVideoReceiver | null>(null);
    const pendingCongestionRecoveryRef = useRef(false);
    const lastRecoveryKeyframeAtMsRef = useRef(-Infinity);
    const lastFrameTimestampUsRef = useRef<number | null>(null);
    const lastFrameCapturedAtMsRef = useRef(-Infinity);
    const syntheticKeyframeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const mseSendChainRef = useRef<Promise<void>>(Promise.resolve());

    // Telemetry refs
    const txFramesRef = useRef(0);
    const txBytesRef = useRef(0);
    const prevTxBytesRef = useRef(0);
    const prevRxBytesRef = useRef(0);
    const prevTxFramesRef = useRef(0);
    const prevRxFramesRef = useRef(0);
    const skippedStaticFramesRef = useRef(0);
    const droppedBackpressureRef = useRef(0);
    const txWidthRef = useRef(0);
    const txHeightRef = useRef(0);
    const consecutiveEncodeErrorsRef = useRef(0);
    const isSharingRef = useRef(false);

    const ensureCapabilities = useCallback(async (): Promise<VideoCapabilities> => {
        if (localCapsRef.current) {
            return localCapsRef.current;
        }
        if (!detectedCapsPromiseRef.current) {
            detectedCapsPromiseRef.current = detectVideoCapabilities();
        }
        const detected = await detectedCapsPromiseRef.current;
        if (!localCapsRef.current) {
            localCapsRef.current = detected.capabilities;
            h264AnnexBRef.current = detected.h264AnnexB;
            if (!hasReceivedServerConfigRef.current) {
                const bestCodec = detected.capabilities.encode[0] ?? 'mse';
                roomConfigRef.current = {
                    version: VIDEO_PROTOCOL_VERSION,
                    mode: bestCodec === 'mse' ? 'mse' : 'webcodecs',
                    codec: bestCodec,
                    commonDecodeCodecs: [...detected.capabilities.decode],
                    maxWidth: detected.capabilities.maxWidth,
                    maxHeight: detected.capabilities.maxHeight,
                    maxBitrate: detected.capabilities.maxBitrate,
                    reason: 'local-default',
                };
                activeCodecRef.current = bestCodec;
            }
        }
        return localCapsRef.current;
    }, []);

    // Initialize WebCodecs incoming video receiver once
    useEffect(() => {
        const receiver = new WebCodecsVideoReceiver({
            sink: {
                onFrame: (videoFrame) => {
                    if (onRenderFrameRef.current) {
                        onRenderFrameRef.current(videoFrame);
                    } else {
                        videoFrame.close();
                    }
                },
                clear: () => {
                    onClearCanvasRef.current?.();
                },
            },
            onRequestKeyframe: () => {
                onRequestKeyframeRef.current?.();
            },
            onCodecFailure: (failedCodec, err) => {
                console.warn(
                    `Persistent WebCodecs video decode errors for ${failedCodec}, downgrading:`,
                    err
                );
                if (localCapsRef.current) {
                    const updated = removeVideoCodecFromCapabilities(
                        localCapsRef.current,
                        failedCodec,
                        'decode'
                    );
                    localCapsRef.current = updated;
                    onVideoCapabilitiesChangedRef.current?.(updated);
                }
            },
        });
        receiverRef.current = receiver;
        void ensureCapabilities();

        return () => {
            receiver.close();
            receiverRef.current = null;
        };
    }, [ensureCapabilities]);

    // 1-second rolling telemetry snapshot
    useEffect(() => {
        const timer = setInterval(() => {
            const config = roomConfigRef.current;
            const rxStats = receiverRef.current?.getStats() ?? {
                activeCodec: null,
                width: 0,
                height: 0,
                rxFrames: 0,
                rxBytes: 0,
                droppedOutOfOrderFrames: 0,
                droppedAwaitingKeyframeFrames: 0,
                keyframeRequests: 0,
                decodeErrors: 0,
            };

            const txBytes = txBytesRef.current;
            const txDeltaBytes = txBytes - prevTxBytesRef.current;
            prevTxBytesRef.current = txBytes;

            const rxDeltaBytes = rxStats.rxBytes - prevRxBytesRef.current;
            prevRxBytesRef.current = rxStats.rxBytes;

            const txFrameDelta = txFramesRef.current - prevTxFramesRef.current;
            prevTxFramesRef.current = txFramesRef.current;

            const rxFrameDelta = rxStats.rxFrames - prevRxFramesRef.current;
            prevRxFramesRef.current = rxStats.rxFrames;

            const activeMode =
                isSharingRef.current
                    ? activeCodecRef.current === 'mse'
                        ? 'mse'
                        : 'webcodecs'
                    : rxStats.activeCodec
                      ? 'webcodecs'
                      : config.mode;

            const displayedCodec = isSharingRef.current
                ? activeCodecRef.current
                : (rxStats.activeCodec ?? config.codec);

            setVideoStats({
                mode: activeMode,
                codec: displayedCodec,
                reason: config.reason,
                width: isSharingRef.current ? txWidthRef.current : rxStats.width,
                height: isSharingRef.current ? txHeightRef.current : rxStats.height,
                fps: isSharingRef.current ? txFrameDelta : rxFrameDelta,
                txKbps: Number(((txDeltaBytes * 8) / 1000).toFixed(1)),
                rxKbps: Number(((rxDeltaBytes * 8) / 1000).toFixed(1)),
                txFrames: txFramesRef.current,
                rxFrames: rxStats.rxFrames,
                skippedStaticFrames: skippedStaticFramesRef.current,
                droppedBackpressureFrames: droppedBackpressureRef.current,
                droppedOutOfOrderFrames: rxStats.droppedOutOfOrderFrames,
                keyframeRequests: rxStats.keyframeRequests,
                decodeErrors: rxStats.decodeErrors,
                usingDedicatedChannel: Boolean(getIsVideoChannelConnectedRef.current?.()),
            });
        }, 1000);

        return () => clearInterval(timer);
    }, []);

    const teardownEncoderPipeline = useCallback(() => {
        if (syntheticKeyframeTimerRef.current !== null) {
            clearTimeout(syntheticKeyframeTimerRef.current);
            syntheticKeyframeTimerRef.current = null;
        }
        if (captureAbortRef.current) {
            captureAbortRef.current.abort();
            captureAbortRef.current = null;
        }
        if (webCodecsEncoderRef.current) {
            webCodecsEncoderRef.current.close();
            webCodecsEncoderRef.current = null;
        }
        if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
            try {
                mediaRecorderRef.current.stop();
            } catch {
                // Ignore
            }
        }
        mediaRecorderRef.current = null;
        if (snapshotCanvasRef.current) {
            snapshotCanvasRef.current.width = 0;
            snapshotCanvasRef.current.height = 0;
        }
        pendingCongestionRecoveryRef.current = false;
        lastFrameTimestampUsRef.current = null;
        lastFrameCapturedAtMsRef.current = -Infinity;
        mseSendChainRef.current = Promise.resolve();
        staticDetectorRef.current.reset();
    }, []);

    const stopScreenShare = useCallback(
        (options?: { notifyServer?: boolean }) => {
            teardownEncoderPipeline();
            onScreenAudioTrackRef.current?.(null);

            if (streamRef.current) {
                streamRef.current.getTracks().forEach((track) => track.stop());
                streamRef.current = null;
            }

            isSharingRef.current = false;
            setIsSharing(false);
            onClearCanvasRef.current?.();
            onLocalShareStopRef.current?.();
            if (options?.notifyServer !== false) {
                onSendControlRef.current(createScreenShareStopMessage(userId));
            }
        },
        [teardownEncoderPipeline, userId]
    );

    const startMsePipeline = useCallback(
        (stream: MediaStream) => {
            teardownEncoderPipeline();
            activeCodecRef.current = 'mse';

            const profile = VIDEO_QUALITY_PROFILES[qualityRef.current];
            const videoTrack = stream.getVideoTracks()[0];
            if (videoTrack && 'contentHint' in videoTrack) {
                try {
                    videoTrack.contentHint = profile.contentHint;
                } catch {
                    // Ignore unsupported contentHint
                }
            }

            const codecs = [
                'video/webm; codecs="vp9"',
                'video/webm; codecs="avc1"',
                'video/webm; codecs="vp8"',
                'video/webm',
            ];
            let selectedMimeType = '';
            for (const codec of codecs) {
                if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(codec)) {
                    selectedMimeType = codec;
                    break;
                }
            }

            const targetBitrate = Math.min(profile.bitrate, roomConfigRef.current.maxBitrate);
            const recorderOptions: MediaRecorderOptions = {
                videoBitsPerSecond: targetBitrate,
                ...(selectedMimeType ? { mimeType: selectedMimeType } : {}),
            };

            const mediaRecorder = new MediaRecorder(stream, recorderOptions);
            mediaRecorderRef.current = mediaRecorder;

            const usedMimeType = mediaRecorder.mimeType || selectedMimeType || 'video/webm';
            activeStartMimeRef.current = usedMimeType;
            onSendControlRef.current(createScreenShareStartMessage(userId, usedMimeType));
            onLocalShareStartRef.current?.('mse', usedMimeType);

            // Serialize async Blob -> ArrayBuffer conversions so WebM EBML clusters stay strictly ordered
            // and transmit reliably (dropping a mid-stream WebM chunk permanently breaks MSE decoding).
            mediaRecorder.ondataavailable = (event) => {
                if (event.data.size > 0) {
                    const blob = event.data;
                    mseSendChainRef.current = mseSendChainRef.current
                        .then(async () => {
                            if (mediaRecorderRef.current !== mediaRecorder) return;
                            const buffer = await blob.arrayBuffer();
                            if (mediaRecorderRef.current !== mediaRecorder) return;
                            const chunk = new Uint8Array(buffer);
                            const packet = createScreenShareMessage(userId, chunk);
                            const sent = onSendVideoRef.current(packet, false, true);
                            if (sent) {
                                txFramesRef.current += 1;
                                txBytesRef.current += packet.byteLength;
                            } else {
                                droppedBackpressureRef.current += 1;
                            }
                            onLocalMseChunkRef.current?.(chunk);
                        })
                        .catch((err) => {
                            console.warn('MSE chunk serialization error:', err);
                        });
                }
            };

            mediaRecorder.start(MSE_TIMESLICE_MS);
        },
        [teardownEncoderPipeline, userId]
    );

    const scheduleSnapshotRecovery = useCallback((delayMs: number) => {
        if (syntheticKeyframeTimerRef.current !== null) return;

        const attemptSynthesize = () => {
            syntheticKeyframeTimerRef.current = null;
            const encoder = webCodecsEncoderRef.current;
            if (!encoder || !isSharingRef.current) return;
            if (!encoder.hasPendingKeyframe && !pendingCongestionRecoveryRef.current) {
                return;
            }

            const nowMs = performance.now();
            const bufferedBytes = getVideoBufferedAmountRef.current?.() ?? 0;

            if (pendingCongestionRecoveryRef.current) {
                if (
                    bufferedBytes > VIDEO_RECOVERY_DRAIN_BYTES ||
                    nowMs - lastRecoveryKeyframeAtMsRef.current < 1000
                ) {
                    syntheticKeyframeTimerRef.current = setTimeout(attemptSynthesize, 350);
                    return;
                }
                pendingCongestionRecoveryRef.current = false;
                lastRecoveryKeyframeAtMsRef.current = nowMs;
                encoder.requestKeyframe();
            } else if (bufferedBytes > MAX_VIDEO_KEYFRAME_BUFFERED_BYTES) {
                syntheticKeyframeTimerRef.current = setTimeout(attemptSynthesize, 350);
                return;
            }

            const snapshot = snapshotCanvasRef.current;
            if (
                !snapshot ||
                snapshot.width === 0 ||
                snapshot.height === 0 ||
                typeof VideoFrame === 'undefined'
            ) {
                return;
            }

            // Keep synthesized VideoFrame timestamp strictly monotonic on the same clock base as TrackProcessor
            const elapsedUs =
                lastFrameCapturedAtMsRef.current > -Infinity
                    ? Math.max(1000, Math.round((nowMs - lastFrameCapturedAtMsRef.current) * 1000))
                    : 1000;
            const synthTimestampUs =
                lastFrameTimestampUsRef.current !== null
                    ? lastFrameTimestampUsRef.current + elapsedUs
                    : Math.round(nowMs * 1000);

            lastFrameTimestampUsRef.current = synthTimestampUs;
            lastFrameCapturedAtMsRef.current = nowMs;

            const synthFrame = new VideoFrame(snapshot, {
                timestamp: synthTimestampUs,
            });
            try {
                encoder.encodeFrame(synthFrame, nowMs);
            } finally {
                synthFrame.close();
            }
        };

        syntheticKeyframeTimerRef.current = setTimeout(attemptSynthesize, delayMs);
    }, []);

    const startWebCodecsPipeline = useCallback(
        (initialStream: MediaStream, initialCodec: WebCodecsVideoCodecName) => {
            const launchWebCodecs = (stream: MediaStream, codec: WebCodecsVideoCodecName) => {
                teardownEncoderPipeline();
                activeCodecRef.current = codec;
                consecutiveEncodeErrorsRef.current = 0;

                const profile = VIDEO_QUALITY_PROFILES[qualityRef.current];
                const videoTrack = stream.getVideoTracks()[0];
                if (videoTrack && 'contentHint' in videoTrack) {
                    try {
                        videoTrack.contentHint = profile.contentHint;
                    } catch {
                        // Ignore
                    }
                }

                const abortController = new AbortController();
                captureAbortRef.current = abortController;

                if (typeof document !== 'undefined') {
                    if (!diffCanvasRef.current) {
                        const c = document.createElement('canvas');
                        c.width = THUMBNAIL_WIDTH;
                        c.height = THUMBNAIL_HEIGHT;
                        diffCanvasRef.current = c;
                        diffCtxRef.current = c.getContext('2d', { willReadFrequently: true });
                    } else if (
                        diffCanvasRef.current.width !== THUMBNAIL_WIDTH ||
                        diffCanvasRef.current.height !== THUMBNAIL_HEIGHT
                    ) {
                        diffCanvasRef.current.width = THUMBNAIL_WIDTH;
                        diffCanvasRef.current.height = THUMBNAIL_HEIGHT;
                    }
                }

                const encoder = new WebCodecsVideoEncoder({
                    codec,
                    profile,
                    maxBitrate: roomConfigRef.current.maxBitrate,
                    h264AnnexB: h264AnnexBRef.current,
                    onEncoded: (framePacket) => {
                        if (abortController.signal.aborted) return;
                        consecutiveEncodeErrorsRef.current = 0;

                        const isKey = (framePacket.flags & VIDEO_FRAME_FLAGS.KEYFRAME) !== 0;
                        const wire = createVideoFrameMessage(userId, framePacket);
                        const sent = onSendVideoRef.current(wire, isKey);

                        if (sent) {
                            txFramesRef.current += 1;
                            txBytesRef.current += wire.byteLength;
                            txWidthRef.current = framePacket.width;
                            txHeightRef.current = framePacket.height;
                        } else {
                            // Wait for send buffer to drain before emitting a single recovery keyframe
                            droppedBackpressureRef.current += 1;
                            pendingCongestionRecoveryRef.current = true;
                            scheduleSnapshotRecovery(350);
                        }
                    },
                    onError: (err) => {
                        console.error(`WebCodecs video encoder error (${codec}):`, err);
                        consecutiveEncodeErrorsRef.current += 1;
                        if (consecutiveEncodeErrorsRef.current >= MAX_CONSECUTIVE_ENCODE_ERRORS) {
                            if (localCapsRef.current) {
                                const updated = removeVideoCodecFromCapabilities(
                                    localCapsRef.current,
                                    codec,
                                    'encode'
                                );
                                localCapsRef.current = updated;
                                onVideoCapabilitiesChangedRef.current?.(updated);
                                const nextCodec = selectLocalVideoEncodeCodec(
                                    updated,
                                    roomConfigRef.current
                                );
                                if (streamRef.current && isSharingRef.current) {
                                    if (nextCodec === 'mse') {
                                        startMsePipeline(streamRef.current);
                                    } else {
                                        launchWebCodecs(streamRef.current, nextCodec);
                                    }
                                }
                            }
                        }
                    },
                });
                webCodecsEncoderRef.current = encoder;

                const modeHeader = `webcodecs:${codec}`;
                activeStartMimeRef.current = modeHeader;
                onSendControlRef.current(createScreenShareStartMessage(userId, modeHeader));
                onLocalShareStartRef.current?.('webcodecs', modeHeader);

                const processFrame = (frame: VideoFrame, nowMs: number) => {
                    try {
                        if (abortController.signal.aborted) return;

                        // Pre-encode WebSocket congestion guard: avoid encoding & creating keyframe storms
                        const bufferedBytes = getVideoBufferedAmountRef.current?.() ?? 0;
                        if (pendingCongestionRecoveryRef.current) {
                            if (
                                bufferedBytes > VIDEO_RECOVERY_DRAIN_BYTES ||
                                nowMs - lastRecoveryKeyframeAtMsRef.current < 1000
                            ) {
                                droppedBackpressureRef.current += 1;
                                return;
                            }
                            pendingCongestionRecoveryRef.current = false;
                            lastRecoveryKeyframeAtMsRef.current = nowMs;
                            encoder.requestKeyframe();
                        } else if (bufferedBytes > MAX_VIDEO_DELTA_BUFFERED_BYTES) {
                            droppedBackpressureRef.current += 1;
                            pendingCongestionRecoveryRef.current = true;
                            scheduleSnapshotRecovery(350);
                            return;
                        }

                        let shouldEncode = true;
                        const forceKeyframe = encoder.hasPendingKeyframe;
                        const diffCtx = diffCtxRef.current;
                        if (diffCtx) {
                            try {
                                diffCtx.drawImage(frame, 0, 0, THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT);
                                const img = diffCtx.getImageData(
                                    0,
                                    0,
                                    THUMBNAIL_WIDTH,
                                    THUMBNAIL_HEIGHT
                                );
                                const decision = staticDetectorRef.current.shouldEncode(
                                    img.data,
                                    nowMs,
                                    forceKeyframe
                                );
                                shouldEncode = decision.encode;
                            } catch {
                                shouldEncode = true;
                            }
                        }

                        if (!shouldEncode) {
                            skippedStaticFramesRef.current += 1;
                            return;
                        }

                        // Save last active frame to an offscreen 2D canvas (never holding a VideoFrame)
                        // so on-demand keyframe requests work even when Chrome pauses static screen capture
                        if (typeof document !== 'undefined') {
                            const fw = frame.displayWidth || frame.codedWidth;
                            const fh = frame.displayHeight || frame.codedHeight;
                            if (fw > 0 && fh > 0) {
                                if (!snapshotCanvasRef.current) {
                                    snapshotCanvasRef.current = document.createElement('canvas');
                                    snapshotCtxRef.current =
                                        snapshotCanvasRef.current.getContext('2d');
                                }
                                if (
                                    snapshotCanvasRef.current.width !== fw ||
                                    snapshotCanvasRef.current.height !== fh
                                ) {
                                    snapshotCanvasRef.current.width = fw;
                                    snapshotCanvasRef.current.height = fh;
                                }
                                snapshotCtxRef.current?.drawImage(frame, 0, 0, fw, fh);
                            }
                        }

                        if (onRenderFrameRef.current) {
                            try {
                                onRenderFrameRef.current(frame.clone());
                            } catch {
                                // Ignore clone errors
                            }
                        }

                        lastFrameTimestampUsRef.current = frame.timestamp;
                        lastFrameCapturedAtMsRef.current = nowMs;
                        encoder.encodeFrame(frame, nowMs);
                    } finally {
                        frame.close();
                    }
                };

                const TrackProcessor = (
                    globalThis as unknown as {
                        MediaStreamTrackProcessor?: TrackProcessorConstructor;
                    }
                ).MediaStreamTrackProcessor;

                let lastCapturedAtMs = -Infinity;

                if (TrackProcessor && videoTrack) {
                    const processor = new TrackProcessor({ track: videoTrack });
                    const reader = processor.readable.getReader();

                    let deferredFrame: VideoFrame | null = null;
                    let deferredTimer: ReturnType<typeof setTimeout> | null = null;

                    const clearDeferred = () => {
                        if (deferredTimer !== null) {
                            clearTimeout(deferredTimer);
                            deferredTimer = null;
                        }
                        if (deferredFrame) {
                            deferredFrame.close();
                            deferredFrame = null;
                        }
                    };

                    const flushDeferred = () => {
                        deferredTimer = null;
                        const frame = deferredFrame;
                        deferredFrame = null;
                        if (!frame) return;
                        if (abortController.signal.aborted) {
                            frame.close();
                            return;
                        }
                        const nowMs = performance.now();
                        lastCapturedAtMs = nowMs;
                        processFrame(frame, nowMs);
                    };

                    abortController.signal.addEventListener('abort', clearDeferred);

                    const pump = async () => {
                        try {
                            while (!abortController.signal.aborted) {
                                const { value: frame, done } = await reader.read();
                                if (done || !frame) break;

                                const nowMs = performance.now();
                                const minIntervalMs =
                                    1000 / VIDEO_QUALITY_PROFILES[qualityRef.current].maxFps;
                                const elapsedMs = nowMs - lastCapturedAtMs;

                                if (
                                    !encoder.hasPendingKeyframe &&
                                    elapsedMs < minIntervalMs * 0.85
                                ) {
                                    // Coalesce onto a single trailing-edge slot so the final settled
                                    // frame of a click, keystroke, or scroll is never lost on
                                    // damage-driven desktop capture.
                                    if (deferredFrame) {
                                        deferredFrame.close();
                                    }
                                    deferredFrame = frame;
                                    if (deferredTimer === null) {
                                        const waitMs = Math.max(
                                            4,
                                            Math.ceil(minIntervalMs - elapsedMs)
                                        );
                                        deferredTimer = setTimeout(flushDeferred, waitMs);
                                    }
                                    continue;
                                }

                                clearDeferred();
                                lastCapturedAtMs = nowMs;
                                processFrame(frame, nowMs);
                            }
                        } catch (err) {
                            if (!abortController.signal.aborted) {
                                console.warn('Video capture pump stopped:', err);
                            }
                        } finally {
                            clearDeferred();
                            reader.cancel().catch(() => {});
                        }
                    };
                    void pump();
                } else if (typeof document !== 'undefined' && typeof VideoFrame !== 'undefined') {
                    const hiddenVideo = document.createElement('video');
                    hiddenVideo.muted = true;
                    hiddenVideo.playsInline = true;
                    hiddenVideo.srcObject = stream;
                    void hiddenVideo.play().catch(() => {});

                    let intervalId: ReturnType<typeof setInterval> | null = null;
                    const tick = () => {
                        if (abortController.signal.aborted) {
                            if (intervalId) clearInterval(intervalId);
                            hiddenVideo.srcObject = null;
                            return;
                        }
                        if (hiddenVideo.readyState < 2 || hiddenVideo.videoWidth === 0) return;

                        const nowMs = performance.now();
                        const minIntervalMs =
                            1000 / VIDEO_QUALITY_PROFILES[qualityRef.current].maxFps;
                        if (
                            !encoder.hasPendingKeyframe &&
                            nowMs - lastCapturedAtMs < minIntervalMs * 0.85
                        ) {
                            return;
                        }
                        lastCapturedAtMs = nowMs;
                        const frame = new VideoFrame(hiddenVideo, {
                            timestamp: Math.round(nowMs * 1000),
                        });
                        processFrame(frame, nowMs);
                    };

                    intervalId = setInterval(tick, 33);
                    abortController.signal.addEventListener('abort', () => {
                        if (intervalId) clearInterval(intervalId);
                        hiddenVideo.srcObject = null;
                    });
                } else {
                    startMsePipeline(stream);
                }
            };

            launchWebCodecs(initialStream, initialCodec);
        },
        [scheduleSnapshotRecovery, startMsePipeline, teardownEncoderPipeline, userId]
    );

    const setShareSystemAudio = useCallback((enabled: boolean) => {
        shareSystemAudioRef.current = enabled;
        setShareSystemAudioState(enabled);
    }, []);

    const startScreenShare = useCallback(async () => {
        try {
            const caps = await ensureCapabilities();
            const profile = VIDEO_QUALITY_PROFILES[qualityRef.current];
            const roomCfg = roomConfigRef.current;

            const videoConstraints: MediaTrackConstraints = {
                width: { ideal: Math.min(profile.maxWidth, roomCfg.maxWidth) },
                height: { ideal: Math.min(profile.maxHeight, roomCfg.maxHeight) },
                frameRate: { ideal: profile.maxFps, max: profile.maxFps },
            };

            let stream: MediaStream;
            try {
                stream = await navigator.mediaDevices.getDisplayMedia({
                    video: videoConstraints,
                    audio: shareSystemAudioRef.current,
                });
            } catch (err) {
                if (
                    shareSystemAudioRef.current &&
                    err instanceof DOMException &&
                    err.name !== 'NotAllowedError' &&
                    err.name !== 'AbortError'
                ) {
                    // Retry video-only on platforms/browsers that reject display audio capture
                    stream = await navigator.mediaDevices.getDisplayMedia({
                        video: videoConstraints,
                        audio: false,
                    });
                } else {
                    throw err;
                }
            }

            streamRef.current = stream;
            isSharingRef.current = true;
            setIsSharing(true);

            const videoTrack = stream.getVideoTracks()[0];
            if (videoTrack) {
                videoTrack.onended = () => {
                    stopScreenShare();
                };
            }

            const audioTrack = stream.getAudioTracks()[0] ?? null;
            if (audioTrack) {
                audioTrack.onended = () => {
                    onScreenAudioTrackRef.current?.(null);
                };
            }
            onScreenAudioTrackRef.current?.(audioTrack);

            const selectedCodec = selectLocalVideoEncodeCodec(caps, roomCfg);
            if (selectedCodec === 'mse') {
                startMsePipeline(stream);
            } else {
                startWebCodecsPipeline(stream, selectedCodec);
            }
        } catch (err) {
            // User cancelling the system share dialog is normal and should not toast an error
            if (
                !(
                    err instanceof DOMException &&
                    (err.name === 'NotAllowedError' || err.name === 'AbortError')
                )
            ) {
                console.error('Error starting screen share:', err);
                onErrorRef.current?.('Could not start screen sharing.');
            }
            isSharingRef.current = false;
            setIsSharing(false);
        }
    }, [ensureCapabilities, startMsePipeline, startWebCodecsPipeline, stopScreenShare]);

    const applyRoomVideoConfig = useCallback(
        (config: NegotiatedVideoConfig) => {
            hasReceivedServerConfigRef.current = true;
            roomConfigRef.current = config;

            const localCaps = localCapsRef.current;
            const nextCodec: VideoCodecName = localCaps
                ? selectLocalVideoEncodeCodec(localCaps, config)
                : config.codec;

            // Hot-swap active screen share pipeline seamlessly if room capabilities changed
            if (isSharingRef.current && streamRef.current && nextCodec !== activeCodecRef.current) {
                if (nextCodec === 'mse') {
                    startMsePipeline(streamRef.current);
                } else {
                    startWebCodecsPipeline(streamRef.current, nextCodec);
                }
            } else if (!isSharingRef.current) {
                activeCodecRef.current = nextCodec;
            }
        },
        [startMsePipeline, startWebCodecsPipeline]
    );

    const setVideoQuality = useCallback((nextQuality: VideoQualityPreset) => {
        qualityRef.current = nextQuality;
        setVideoQualityState(nextQuality);

        const profile = VIDEO_QUALITY_PROFILES[nextQuality];
        if (webCodecsEncoderRef.current) {
            webCodecsEncoderRef.current.updateProfile(profile, roomConfigRef.current.maxBitrate);
        }
        if (streamRef.current) {
            const track = streamRef.current.getVideoTracks()[0];
            if (track) {
                if ('contentHint' in track) {
                    try {
                        track.contentHint = profile.contentHint;
                    } catch {
                        // Ignore
                    }
                }
                void track
                    .applyConstraints({
                        width: { ideal: Math.min(profile.maxWidth, roomConfigRef.current.maxWidth) },
                        height: {
                            ideal: Math.min(profile.maxHeight, roomConfigRef.current.maxHeight),
                        },
                        frameRate: { ideal: profile.maxFps, max: profile.maxFps },
                    })
                    .catch(() => {});
            }
        }
    }, []);

    const handleKeyframeRequest = useCallback(() => {
        const encoder = webCodecsEncoderRef.current;
        if (!encoder) return;
        encoder.requestKeyframe();

        // Active capture streams fulfill the keyframe on the next real frame (~66ms).
        // If the screen is static and Chrome's MediaStreamTrackProcessor pauses emitting frames,
        // synthesize a clean keyframe from the 2D snapshot canvas after a short 200ms grace period.
        scheduleSnapshotRecovery(200);
    }, [scheduleSnapshotRecovery]);

    const reannounceScreenShare = useCallback(() => {
        if (!isSharingRef.current || !streamRef.current) return;
        if (activeCodecRef.current === 'mse') {
            // Restart MSE MediaRecorder so peers receive a fresh EBML init header
            startMsePipeline(streamRef.current);
            return;
        }
        onSendControlRef.current(
            createScreenShareStartMessage(userId, activeStartMimeRef.current)
        );
        handleKeyframeRequest();
    }, [handleKeyframeRequest, startMsePipeline, userId]);

    const feedIncomingVideoFrame = useCallback(
        (frame: VideoFramePacket, rawByteLength?: number) => {
            receiverRef.current?.receiveFrame(frame, rawByteLength);
        },
        []
    );

    const resetVideoReceiver = useCallback(() => {
        receiverRef.current?.reset();
    }, []);

    useEffect(() => {
        return () => {
            teardownEncoderPipeline();
            onScreenAudioTrackRef.current?.(null);
            if (streamRef.current) {
                streamRef.current.getTracks().forEach((t) => t.stop());
                streamRef.current = null;
            }
        };
    }, [teardownEncoderPipeline]);

    return {
        isSharing,
        startScreenShare,
        stopScreenShare,
        reannounceScreenShare,
        videoQuality,
        setVideoQuality,
        shareSystemAudio,
        setShareSystemAudio,
        getVideoCapabilities: ensureCapabilities,
        applyRoomVideoConfig,
        handleKeyframeRequest,
        feedIncomingVideoFrame,
        resetVideoReceiver,
        videoStats,
    };
}
