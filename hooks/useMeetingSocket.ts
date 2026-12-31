import { useEffect, useRef, useState, useCallback } from 'react';
import {
    MAX_AUDIO_BUFFERED_BYTES,
    MAX_VIDEO_DELTA_BUFFERED_BYTES,
    MAX_VIDEO_KEYFRAME_BUFFERED_BYTES,
} from '@/components/constants';
import {
    AudioCapabilities,
    AudioFramePacket,
    NegotiatedAudioConfig,
} from '@/modules/audio/types';
import {
    NegotiatedVideoConfig,
    VideoCapabilities,
    VideoFramePacket,
} from '@/modules/video/types';
import {
    computeReconnectDelayMs,
    createAudioCapabilitiesMessage,
    createJoinMessage,
    createVideoCapabilitiesMessage,
    createVideoKeyframeRequestMessage,
    parseMessage,
    User,
    ParsedMessage,
} from '@/modules/protocol';

export type ConnectionState =
    | 'idle'
    | 'connecting'
    | 'connected'
    | 'reconnecting'
    | 'disconnected';

interface UseMeetingSocketProps {
    roomId: string;
    userId: string;
    username: string;
    hostKey?: string | null;
    enabled?: boolean;
    getAudioCapabilities?: () => Promise<AudioCapabilities>;
    getVideoCapabilities?: () => Promise<VideoCapabilities>;
    onUserListUpdate?: (users: User[]) => void;
    onAudioData?: (userId: string, data: Uint8Array) => void;
    onAudioFrame?: (userId: string, frame: AudioFramePacket, rawByteLength: number) => void;
    onAudioConfig?: (config: NegotiatedAudioConfig) => void;
    onVideoFrame?: (userId: string, frame: VideoFramePacket, rawByteLength: number) => void;
    onVideoConfig?: (config: NegotiatedVideoConfig) => void;
    onVideoKeyframeRequest?: (requesterUserId: string) => void;
    onScreenData?: (userId: string, data: Uint8Array) => void;
    onScreenShareStart?: (userId: string, mimeType: string) => void;
    onChatData?: (message: ParsedMessage & { type: 'CHAT' }) => void;
    onReconnected?: () => void;
}

const MAX_RECONNECT_ATTEMPTS = 8;

function resolveWsBaseUrl(): string {
    const configuredHost = process.env.NEXT_PUBLIC_API_URL?.trim();
    if (configuredHost) {
        const normalized = configuredHost.replace(/^http/, 'ws').replace(/\/+$/, '');
        return normalized.endsWith('/ws') ? normalized : `${normalized}/ws`;
    }
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${window.location.host}/ws`;
}

export function useMeetingSocket({
    roomId,
    userId,
    username,
    hostKey,
    enabled = true,
    getAudioCapabilities,
    getVideoCapabilities,
    onUserListUpdate,
    onAudioData,
    onAudioFrame,
    onAudioConfig,
    onVideoFrame,
    onVideoConfig,
    onVideoKeyframeRequest,
    onScreenData,
    onScreenShareStart,
    onChatData,
    onReconnected,
}: UseMeetingSocketProps) {
    const socketRef = useRef<WebSocket | null>(null);
    const videoSocketRef = useRef<WebSocket | null>(null);
    const [isConnected, setIsConnected] = useState(false);
    const [connectionState, setConnectionState] = useState<ConnectionState>(
        enabled ? 'connecting' : 'idle'
    );
    const [reconnectAttempt, setReconnectAttempt] = useState(0);
    const [isVideoChannelConnected, setIsVideoChannelConnected] = useState(false);
    const [connectionError, setConnectionError] = useState<{ code: number; reason: string } | null>(
        null
    );
    const [manualReconnectNonce, setManualReconnectNonce] = useState(0);

    // Use refs for callbacks to avoid re-connecting when they change
    const getAudioCapabilitiesRef = useRef(getAudioCapabilities);
    const getVideoCapabilitiesRef = useRef(getVideoCapabilities);
    const onUserListUpdateRef = useRef(onUserListUpdate);
    const onAudioDataRef = useRef(onAudioData);
    const onAudioFrameRef = useRef(onAudioFrame);
    const onAudioConfigRef = useRef(onAudioConfig);
    const onVideoFrameRef = useRef(onVideoFrame);
    const onVideoConfigRef = useRef(onVideoConfig);
    const onVideoKeyframeRequestRef = useRef(onVideoKeyframeRequest);
    const onScreenDataRef = useRef(onScreenData);
    const onScreenShareStartRef = useRef(onScreenShareStart);
    const onChatDataRef = useRef(onChatData);
    const onReconnectedRef = useRef(onReconnected);

    const hasConnectedOnceRef = useRef(false);

    useEffect(() => {
        getAudioCapabilitiesRef.current = getAudioCapabilities;
        getVideoCapabilitiesRef.current = getVideoCapabilities;
        onUserListUpdateRef.current = onUserListUpdate;
        onAudioDataRef.current = onAudioData;
        onAudioFrameRef.current = onAudioFrame;
        onAudioConfigRef.current = onAudioConfig;
        onVideoFrameRef.current = onVideoFrame;
        onVideoConfigRef.current = onVideoConfig;
        onVideoKeyframeRequestRef.current = onVideoKeyframeRequest;
        onScreenDataRef.current = onScreenData;
        onScreenShareStartRef.current = onScreenShareStart;
        onChatDataRef.current = onChatData;
        onReconnectedRef.current = onReconnected;
    }, [
        getAudioCapabilities,
        getVideoCapabilities,
        onUserListUpdate,
        onAudioData,
        onAudioFrame,
        onAudioConfig,
        onVideoFrame,
        onVideoConfig,
        onVideoKeyframeRequest,
        onScreenData,
        onScreenShareStart,
        onChatData,
        onReconnected,
    ]);

    const handleIncomingBinary = useCallback(
        (rawData: ArrayBuffer) => {
            const parsed = parseMessage(rawData);

            if (parsed.type === 'AUDIO_FRAME') {
                if (parsed.userId !== userId && onAudioFrameRef.current) {
                    onAudioFrameRef.current(parsed.userId, parsed.frame, parsed.rawByteLength);
                }
            } else if (parsed.type === 'AUDIO') {
                if (parsed.userId !== userId && onAudioDataRef.current) {
                    onAudioDataRef.current(parsed.userId, parsed.buffer);
                }
            } else if (parsed.type === 'AUDIO_CONFIG') {
                if (onAudioConfigRef.current) {
                    onAudioConfigRef.current(parsed.config);
                }
            } else if (parsed.type === 'VIDEO_FRAME') {
                if (parsed.userId !== userId && onVideoFrameRef.current) {
                    onVideoFrameRef.current(parsed.userId, parsed.frame, parsed.rawByteLength);
                }
            } else if (parsed.type === 'VIDEO_CONFIG') {
                if (onVideoConfigRef.current) {
                    onVideoConfigRef.current(parsed.config);
                }
            } else if (parsed.type === 'VIDEO_KEYFRAME_REQUEST') {
                if (onVideoKeyframeRequestRef.current) {
                    onVideoKeyframeRequestRef.current(parsed.userId);
                }
            } else if (parsed.type === 'USER_LIST_UPDATE') {
                if (onUserListUpdateRef.current) {
                    onUserListUpdateRef.current(parsed.users);
                }
            } else if (parsed.type === 'SCREEN_SHARE') {
                if (parsed.userId !== userId && onScreenDataRef.current) {
                    onScreenDataRef.current(parsed.userId, parsed.buffer);
                }
            } else if (parsed.type === 'SCREEN_SHARE_STOP') {
                if (parsed.userId !== userId && onScreenDataRef.current) {
                    onScreenDataRef.current(parsed.userId, new Uint8Array(0));
                }
            } else if (parsed.type === 'SCREEN_SHARE_START') {
                if (parsed.userId !== userId && onScreenShareStartRef.current) {
                    onScreenShareStartRef.current(parsed.userId, parsed.mimeType);
                }
            } else if (parsed.type === 'CHAT') {
                if (onChatDataRef.current) {
                    onChatDataRef.current(parsed);
                }
            }
        },
        [userId]
    );

    const reconnectNow = useCallback(() => {
        setConnectionError(null);
        setReconnectAttempt(0);
        setManualReconnectNonce((n) => n + 1);
    }, []);

    // Primary control / audio / chat WebSocket with exponential-backoff auto-reconnect
    useEffect(() => {
        if (!enabled || !roomId || !userId) {
            return;
        }

        let cancelled = false;
        let attempt = 0;
        let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
        let currentSocket: WebSocket | null = null;

        const clearReconnectTimer = () => {
            if (reconnectTimer !== null) {
                clearTimeout(reconnectTimer);
                reconnectTimer = null;
            }
        };

        const connect = (isRetry: boolean) => {
            if (cancelled) return;
            clearReconnectTimer();

            const wsBase = resolveWsBaseUrl();
            let wsUrl = `${wsBase}/room/${encodeURIComponent(roomId)}`;
            if (hostKey) {
                wsUrl += `?key=${encodeURIComponent(hostKey)}`;
            }

            setConnectionState(isRetry ? 'reconnecting' : 'connecting');

            const socket = new WebSocket(wsUrl);
            currentSocket = socket;
            socketRef.current = socket;
            socket.binaryType = 'arraybuffer';

            socket.onopen = () => {
                if (cancelled || currentSocket !== socket) {
                    socket.close(1000, 'Superseded');
                    return;
                }

                const wasReconnect = hasConnectedOnceRef.current;
                hasConnectedOnceRef.current = true;
                attempt = 0;

                setIsConnected(true);
                setConnectionState('connected');
                setReconnectAttempt(0);
                setConnectionError(null);

                const performHandshake = async () => {
                    try {
                        const [audioCaps, videoCaps] = await Promise.all([
                            getAudioCapabilitiesRef.current?.() ?? Promise.resolve(null),
                            getVideoCapabilitiesRef.current?.() ?? Promise.resolve(null),
                        ]);

                        if (audioCaps && socket.readyState === WebSocket.OPEN) {
                            socket.send(createAudioCapabilitiesMessage(userId, audioCaps));
                        }
                        if (videoCaps && socket.readyState === WebSocket.OPEN) {
                            socket.send(createVideoCapabilitiesMessage(userId, videoCaps));
                        }
                    } catch (err) {
                        console.warn('Media capability detection failed:', err);
                    }

                    if (socket.readyState === WebSocket.OPEN) {
                        const joinMessage = createJoinMessage(userId, username);
                        socket.send(joinMessage);
                        if (wasReconnect) {
                            onReconnectedRef.current?.();
                        }
                    }
                };

                void performHandshake();
            };

            socket.onclose = (event) => {
                if (socketRef.current === socket) {
                    socketRef.current = null;
                }
                if (cancelled || currentSocket !== socket) {
                    return;
                }

                setIsConnected(false);

                if (event.code === 4004) {
                    setConnectionState('disconnected');
                    setConnectionError({ code: 4004, reason: 'Room not found or not started.' });
                    return;
                }

                if (event.code === 1000) {
                    setConnectionState('disconnected');
                    return;
                }

                if (attempt < MAX_RECONNECT_ATTEMPTS) {
                    const delayMs = computeReconnectDelayMs(attempt);
                    attempt += 1;
                    setReconnectAttempt(attempt);
                    setConnectionState('reconnecting');
                    reconnectTimer = setTimeout(() => {
                        connect(true);
                    }, delayMs);
                } else {
                    setConnectionState('disconnected');
                    setConnectionError({
                        code: event.code || 1006,
                        reason: 'Unable to reconnect to the meeting server.',
                    });
                }
            };

            socket.onmessage = (event) => {
                if (event.data instanceof ArrayBuffer) {
                    handleIncomingBinary(event.data);
                }
            };
        };

        const handleOnline = () => {
            if (cancelled) return;
            if (reconnectTimer !== null) {
                attempt = Math.min(attempt, 1);
                connect(true);
            }
        };

        window.addEventListener('online', handleOnline);
        connect(false);

        return () => {
            cancelled = true;
            clearReconnectTimer();
            window.removeEventListener('online', handleOnline);
            setIsConnected(false);
            if (currentSocket) {
                currentSocket.close(1000, 'Cleanup');
            }
            if (socketRef.current === currentSocket) {
                socketRef.current = null;
            }
        };
    }, [enabled, roomId, userId, username, hostKey, handleIncomingBinary, manualReconnectNonce]);

    // Dedicated video media WebSocket (isolates screen-share bursts from audio TCP buffer)
    useEffect(() => {
        if (!enabled || !isConnected || !userId) {
            return;
        }

        let cancelled = false;
        let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
        let currentSocket: WebSocket | null = null;

        const connectVideoChannel = () => {
            if (cancelled) return;
            const wsBase = resolveWsBaseUrl();
            const videoUrl = `${wsBase}/room/${encodeURIComponent(roomId)}?channel=video&userId=${encodeURIComponent(userId)}`;

            const vs = new WebSocket(videoUrl);
            vs.binaryType = 'arraybuffer';
            currentSocket = vs;
            videoSocketRef.current = vs;

            vs.onopen = () => {
                if (!cancelled) {
                    setIsVideoChannelConnected(true);
                }
            };

            vs.onmessage = (event) => {
                if (event.data instanceof ArrayBuffer) {
                    handleIncomingBinary(event.data);
                }
            };

            vs.onclose = () => {
                if (videoSocketRef.current === vs) {
                    videoSocketRef.current = null;
                }
                if (!cancelled) {
                    setIsVideoChannelConnected(false);
                    reconnectTimer = setTimeout(connectVideoChannel, 2000);
                }
            };
        };

        connectVideoChannel();

        return () => {
            cancelled = true;
            if (reconnectTimer) clearTimeout(reconnectTimer);
            setIsVideoChannelConnected(false);
            if (currentSocket) {
                currentSocket.close(1000, 'Cleanup');
            }
            if (videoSocketRef.current === currentSocket) {
                videoSocketRef.current = null;
            }
        };
    }, [enabled, isConnected, roomId, userId, handleIncomingBinary]);

    const sendMessage = useCallback((data: Uint8Array): boolean => {
        if (socketRef.current?.readyState === WebSocket.OPEN) {
            socketRef.current.send(data);
            return true;
        }
        return false;
    }, []);

    const sendAudioMessage = useCallback((data: Uint8Array): boolean => {
        const socket = socketRef.current;
        if (!socket || socket.readyState !== WebSocket.OPEN) {
            return false;
        }
        if (socket.bufferedAmount > MAX_AUDIO_BUFFERED_BYTES) {
            return false;
        }
        socket.send(data);
        return true;
    }, []);

    const sendVideoMessage = useCallback(
        (data: Uint8Array, isKeyframe = false, reliable = false): boolean => {
            // Prefer dedicated video channel so video bursts never stall audio
            const dedicated = videoSocketRef.current;
            const target =
                dedicated && dedicated.readyState === WebSocket.OPEN
                    ? dedicated
                    : socketRef.current;

            if (!target || target.readyState !== WebSocket.OPEN) {
                return false;
            }

            // Continuous MSE WebM streams corrupt permanently if mid-stream chunks are dropped,
            // so reliable mode uses a high safety ceiling instead of the frame-drop thresholds.
            const limit = reliable
                ? 4 * 1024 * 1024
                : isKeyframe
                  ? MAX_VIDEO_KEYFRAME_BUFFERED_BYTES
                  : MAX_VIDEO_DELTA_BUFFERED_BYTES;
            if (target.bufferedAmount > limit) {
                return false;
            }

            target.send(data);
            return true;
        },
        []
    );

    const sendAudioCapabilities = useCallback(
        (capabilities: AudioCapabilities) => {
            const socket = socketRef.current;
            if (socket?.readyState === WebSocket.OPEN) {
                socket.send(createAudioCapabilitiesMessage(userId, capabilities));
            }
        },
        [userId]
    );

    const sendVideoCapabilities = useCallback(
        (capabilities: VideoCapabilities) => {
            const socket = socketRef.current;
            if (socket?.readyState === WebSocket.OPEN) {
                socket.send(createVideoCapabilitiesMessage(userId, capabilities));
            }
        },
        [userId]
    );

    const sendVideoKeyframeRequest = useCallback(() => {
        const socket = socketRef.current;
        if (socket?.readyState === WebSocket.OPEN) {
            socket.send(createVideoKeyframeRequestMessage(userId));
        }
    }, [userId]);

    const getVideoBufferedAmount = useCallback((): number => {
        const dedicated = videoSocketRef.current;
        const target =
            dedicated && dedicated.readyState === WebSocket.OPEN
                ? dedicated
                : socketRef.current;
        if (!target || target.readyState !== WebSocket.OPEN) {
            return 0;
        }
        return target.bufferedAmount;
    }, []);

    return {
        isConnected,
        connectionState: enabled ? connectionState : 'idle',
        reconnectAttempt,
        maxReconnectAttempts: MAX_RECONNECT_ATTEMPTS,
        reconnectNow,
        isVideoChannelConnected,
        connectionError,
        sendMessage,
        sendAudioMessage,
        sendVideoMessage,
        getVideoBufferedAmount,
        sendAudioCapabilities,
        sendVideoCapabilities,
        sendVideoKeyframeRequest,
    };
}
