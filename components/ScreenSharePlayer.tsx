import { useEffect, useRef } from "react";
import { VideoStatsSnapshot, VideoTransportMode } from "@/modules/video/types";

type MseInputFn = (data: Uint8Array) => void;
type FrameInputFn = (frame: VideoFrame) => void;

const TARGET_LATENCY = 0.2; // Tuned MSE fallback buffer target (down from 0.5s)
const MAX_SPEED = 1.5;
const MIN_SPEED = 0.85;
const BUFFER_RETENTION_SEC = 2.0;

export default function ScreenSharePlayer({
    mode = "webcodecs",
    inputRef,
    frameInputRef,
    clearCanvasRef,
    mimeType = 'video/webm; codecs="vp9"',
    videoStats,
}: {
    mode?: VideoTransportMode;
    inputRef: React.MutableRefObject<MseInputFn | null>;
    frameInputRef?: React.MutableRefObject<FrameInputFn | null>;
    clearCanvasRef?: React.MutableRefObject<(() => void) | null>;
    mimeType?: string;
    videoStats?: VideoStatsSnapshot;
}) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const pendingFrameRef = useRef<VideoFrame | null>(null);
    const rafIdRef = useRef<number | null>(null);

    const videoRef = useRef<HTMLVideoElement>(null);
    const mediaSourceRef = useRef<MediaSource | null>(null);
    const sourceBufferRef = useRef<SourceBuffer | null>(null);
    const queueRef = useRef<Uint8Array[]>([]);
    const isAppendingRef = useRef(false);

    // Zero-buffer WebCodecs <canvas> rendering with rAF frame coalescing
    useEffect(() => {
        if (mode !== "webcodecs") {
            return;
        }

        const drawPending = () => {
            rafIdRef.current = null;
            const frame = pendingFrameRef.current;
            pendingFrameRef.current = null;
            if (!frame) return;

            try {
                const canvas = canvasRef.current;
                if (!canvas) return;
                const width = frame.displayWidth || frame.codedWidth;
                const height = frame.displayHeight || frame.codedHeight;
                if (width > 0 && height > 0) {
                    if (canvas.width !== width || canvas.height !== height) {
                        canvas.width = width;
                        canvas.height = height;
                    }
                    const ctx = canvas.getContext("2d");
                    ctx?.drawImage(frame, 0, 0, width, height);
                }
            } finally {
                frame.close();
            }
        };

        const enqueueFrame = (frame: VideoFrame) => {
            // Coalesce back-to-back decoded frames so we always display the freshest frame
            if (pendingFrameRef.current) {
                pendingFrameRef.current.close();
            }
            pendingFrameRef.current = frame;
            if (rafIdRef.current === null) {
                rafIdRef.current = requestAnimationFrame(drawPending);
            }
        };

        const clearCanvas = () => {
            if (pendingFrameRef.current) {
                pendingFrameRef.current.close();
                pendingFrameRef.current = null;
            }
            const canvas = canvasRef.current;
            if (canvas) {
                const ctx = canvas.getContext("2d");
                ctx?.clearRect(0, 0, canvas.width, canvas.height);
            }
        };

        if (frameInputRef) {
            frameInputRef.current = enqueueFrame;
        }
        if (clearCanvasRef) {
            clearCanvasRef.current = clearCanvas;
        }

        return () => {
            if (frameInputRef) frameInputRef.current = null;
            if (clearCanvasRef) clearCanvasRef.current = null;
            if (rafIdRef.current !== null) {
                cancelAnimationFrame(rafIdRef.current);
                rafIdRef.current = null;
            }
            if (pendingFrameRef.current) {
                pendingFrameRef.current.close();
                pendingFrameRef.current = null;
            }
        };
    }, [mode, frameInputRef, clearCanvasRef]);

    // Tuned MSE fallback playback with automatic buffer eviction
    useEffect(() => {
        if (mode !== "mse") {
            return;
        }
        const video = videoRef.current;
        if (!video) return;

        const queue = queueRef.current;
        const mediaSource = new MediaSource();
        const objectUrl = URL.createObjectURL(mediaSource);
        mediaSourceRef.current = mediaSource;
        video.src = objectUrl;

        const adjustPlaybackSpeed = () => {
            if (!video || video.buffered.length === 0) return;

            const bufferedEnd = video.buffered.end(video.buffered.length - 1);
            const latency = bufferedEnd - video.currentTime;

            let targetRate = 1.0;
            if (latency < TARGET_LATENCY / 2) {
                targetRate = MIN_SPEED;
            } else if (latency < TARGET_LATENCY) {
                targetRate = 0.95;
            } else if (latency > TARGET_LATENCY * 2) {
                const extra = latency - TARGET_LATENCY * 2;
                targetRate = Math.min(1.0 + 0.15 + extra * 0.25, MAX_SPEED);
            }

            if (Math.abs(video.playbackRate - targetRate) > 0.05) {
                video.playbackRate = targetRate;
            }

            if (video.paused && latency > TARGET_LATENCY) {
                video.play().catch(() => {});
            }
        };

        const appendNext = () => {
            const sb = sourceBufferRef.current;
            const ms = mediaSourceRef.current;

            if (
                !sb ||
                !ms ||
                ms.readyState !== "open" ||
                sb.updating ||
                isAppendingRef.current
            ) {
                adjustPlaybackSpeed();
                return;
            }

            // Evict old buffered segments to prevent QuotaExceededError on long screen shares
            if (sb.buffered.length > 0) {
                const start = sb.buffered.start(0);
                const pruneEnd = video.currentTime - BUFFER_RETENTION_SEC;
                if (pruneEnd > start + 1.0) {
                    try {
                        sb.remove(start, pruneEnd);
                        return;
                    } catch {
                        // Fall through to append
                    }
                }
            }

            if (queue.length === 0) {
                adjustPlaybackSpeed();
                return;
            }

            const chunk = queue.shift();
            if (!chunk) return;

            try {
                isAppendingRef.current = true;
                sb.appendBuffer(chunk.slice().buffer);
            } catch (err) {
                console.error("MSE appendBuffer failed:", err);
            } finally {
                isAppendingRef.current = false;
            }

            adjustPlaybackSpeed();
        };

        const onSourceOpen = () => {
            if (!MediaSource.isTypeSupported(mimeType)) {
                console.error("Unsupported MIME:", mimeType);
                return;
            }
            if (mediaSource.sourceBuffers.length > 0) return;

            const sb = mediaSource.addSourceBuffer(mimeType);
            sb.mode = "sequence";
            sourceBufferRef.current = sb;

            sb.addEventListener("updateend", appendNext);
            appendNext();
        };

        mediaSource.addEventListener("sourceopen", onSourceOpen);

        inputRef.current = (data: Uint8Array) => {
            queue.push(data);
            appendNext();
        };

        return () => {
            inputRef.current = null;
            const sb = sourceBufferRef.current;
            if (sb) {
                try {
                    sb.abort();
                } catch {}
            }
            if (mediaSource.readyState === "open") {
                try {
                    mediaSource.endOfStream();
                } catch {}
            }
            mediaSource.removeEventListener("sourceopen", onSourceOpen);
            URL.revokeObjectURL(objectUrl);

            sourceBufferRef.current = null;
            mediaSourceRef.current = null;
            queue.length = 0;
        };
    }, [mode, mimeType, inputRef]);

    const badgeCodec =
        videoStats?.mode === "webcodecs"
            ? videoStats.codec.toUpperCase()
            : "MSE";
    const badgeKbps =
        videoStats && (videoStats.txKbps > 0 || videoStats.rxKbps > 0)
            ? `${Math.max(videoStats.txKbps, videoStats.rxKbps)} kbps`
            : null;

    return (
        <div className="w-full h-full flex items-center justify-center bg-black rounded-3xl overflow-hidden shadow-2xl border border-white/10 relative group">
            {mode === "webcodecs" ? (
                <canvas
                    ref={canvasRef}
                    className="w-full h-full object-contain"
                />
            ) : (
                <video
                    ref={videoRef}
                    className="w-full h-full object-contain"
                    autoPlay
                    playsInline
                    muted
                    controls={false}
                />
            )}
            <div className="absolute top-4 right-4 bg-black/70 border border-white/10 backdrop-blur-md px-3 py-1 rounded-full text-[11px] font-mono text-neutral-200 flex items-center gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse"></span>
                <span>{badgeCodec}</span>
                {videoStats && videoStats.width > 0 && (
                    <span>
                        {videoStats.width}×{videoStats.height}
                    </span>
                )}
                {videoStats && videoStats.fps > 0 && <span>{videoStats.fps} fps</span>}
                {badgeKbps && <span>{badgeKbps}</span>}
            </div>
        </div>
    );
}
