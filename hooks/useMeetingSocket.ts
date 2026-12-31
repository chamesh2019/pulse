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
    createAudioCapabilitiesMessage,
    createJoinMessage,
    createVideoCapabilitiesMessage,
    createVideoKeyframeRequestMessage,
    parseMessage,
    User,
    ParsedMessage,
} from '@/modules/protocol';

interface UseMeetingSocketProps {
    roomId: string;
    userId: string;
    username: string;
    hostKey?: string | null;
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
}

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
}: UseMeetingSocketProps) {
    const socketRef = useRef<WebSocket | null>(null);
    const videoSocketRef = useRef<WebSocket | null>(null);
    const [isConnected, setIsConnected] = useState(false);
    const [isVideoChannelConnected, setIsVideoChannelConnected] = useState(false);
    const [connectionError, setConnectionError] = useState<{ code: number; reason: string } | null>(
        null
    );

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

    const hasConnectedRef = useRef(false);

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

    // Primary control / audio / chat WebSocket
    useEffect(() => {
        const wsBase = resolveWsBaseUrl();
        let wsUrl = `${wsBase}/room/${encodeURIComponent(roomId)}`;
        if (hostKey) {
            wsUrl += `?key=${encodeURIComponent(hostKey)}`;
        }

        console.log('Connecting to:', wsUrl);
        hasConnectedRef.current = false;

        const socket = new WebSocket(wsUrl);
        socketRef.current = socket;
        socket.binaryType = 'arraybuffer';

        socket.onopen = () => {
            setIsConnected(true);
            setConnectionError(null);
            hasConnectedRef.current = true;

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
                }
            };

            void performHandshake();
        };

        socket.onclose = (event) => {
            setIsConnected(false);
            console.log('Socket closed', event.code, event.reason);
            if (event.code === 4004) {
                setConnectionError({ code: 4004, reason: 'Room not found or not started.' });
            } else if (event.code !== 1000 && hasConnectedRef.current) {
                setConnectionError({ code: event.code, reason: 'Connection lost.' });
            }
        };

        socket.onmessage = (event) => {
            if (event.data instanceof ArrayBuffer) {
                handleIncomingBinary(event.data);
            }
        };

        return () => {
            socket.close();
            socketRef.current = null;
        };
    }, [roomId, userId, username, hostKey, handleIncomingBinary]);

    // Dedicated video media WebSocket (isolates screen-share bursts from audio TCP buffer)
    useEffect(() => {
        if (!isConnected || !userId) {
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
    }, [isConnected, roomId, userId, handleIncomingBinary]);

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
