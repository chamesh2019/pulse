import { useEffect, useRef, useState, useCallback } from 'react';
import { MAX_AUDIO_BUFFERED_BYTES } from '@/components/constants';
import {
    AudioCapabilities,
    AudioFramePacket,
    NegotiatedAudioConfig,
} from '@/modules/audio/types';
import {
    createAudioCapabilitiesMessage,
    createJoinMessage,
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
    onUserListUpdate?: (users: User[]) => void;
    onAudioData?: (userId: string, data: Uint8Array) => void;
    onAudioFrame?: (userId: string, frame: AudioFramePacket, rawByteLength: number) => void;
    onAudioConfig?: (config: NegotiatedAudioConfig) => void;
    onScreenData?: (userId: string, data: Uint8Array) => void;
    onScreenShareStart?: (userId: string, mimeType: string) => void;
    onChatData?: (message: ParsedMessage & { type: 'CHAT' }) => void;
}

export function useMeetingSocket({
    roomId,
    userId,
    username,
    hostKey,
    getAudioCapabilities,
    onUserListUpdate,
    onAudioData,
    onAudioFrame,
    onAudioConfig,
    onScreenData,
    onScreenShareStart,
    onChatData,
}: UseMeetingSocketProps) {
    const socketRef = useRef<WebSocket | null>(null);
    const [isConnected, setIsConnected] = useState(false);
    const [connectionError, setConnectionError] = useState<{ code: number; reason: string } | null>(
        null
    );

    // Use refs for callbacks to avoid re-connecting when they change
    const getAudioCapabilitiesRef = useRef(getAudioCapabilities);
    const onUserListUpdateRef = useRef(onUserListUpdate);
    const onAudioDataRef = useRef(onAudioData);
    const onAudioFrameRef = useRef(onAudioFrame);
    const onAudioConfigRef = useRef(onAudioConfig);
    const onScreenDataRef = useRef(onScreenData);
    const onScreenShareStartRef = useRef(onScreenShareStart);
    const onChatDataRef = useRef(onChatData);

    const hasConnectedRef = useRef(false);

    useEffect(() => {
        getAudioCapabilitiesRef.current = getAudioCapabilities;
        onUserListUpdateRef.current = onUserListUpdate;
        onAudioDataRef.current = onAudioData;
        onAudioFrameRef.current = onAudioFrame;
        onAudioConfigRef.current = onAudioConfig;
        onScreenDataRef.current = onScreenData;
        onScreenShareStartRef.current = onScreenShareStart;
        onChatDataRef.current = onChatData;
    }, [
        getAudioCapabilities,
        onUserListUpdate,
        onAudioData,
        onAudioFrame,
        onAudioConfig,
        onScreenData,
        onScreenShareStart,
        onChatData,
    ]);

    useEffect(() => {
        const configuredHost = process.env.NEXT_PUBLIC_API_URL?.trim();
        let wsBase: string;
        if (configuredHost) {
            wsBase = configuredHost.replace(/^http/, 'ws').replace(/\/+$/, '');
            if (!wsBase.endsWith('/ws')) {
                wsBase = `${wsBase}/ws`;
            }
        } else {
            const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
            wsBase = `${protocol}//${window.location.host}/ws`;
        }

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
                    if (getAudioCapabilitiesRef.current) {
                        const capabilities = await getAudioCapabilitiesRef.current();
                        if (socket.readyState === WebSocket.OPEN) {
                            socket.send(createAudioCapabilitiesMessage(userId, capabilities));
                        }
                    }
                } catch (err) {
                    console.warn('Audio capability detection failed:', err);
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
            if (!(event.data instanceof ArrayBuffer)) {
                return;
            }
            const parsed = parseMessage(event.data);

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
        };

        return () => {
            socket.close();
            socketRef.current = null;
        };
    }, [roomId, userId, username, hostKey]);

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
        // Drop stale real-time audio frames if the send buffer is congested
        if (socket.bufferedAmount > MAX_AUDIO_BUFFERED_BYTES) {
            return false;
        }
        socket.send(data);
        return true;
    }, []);

    const sendAudioCapabilities = useCallback(
        (capabilities: AudioCapabilities) => {
            const socket = socketRef.current;
            if (socket?.readyState === WebSocket.OPEN) {
                socket.send(createAudioCapabilitiesMessage(userId, capabilities));
            }
        },
        [userId]
    );

    return {
        isConnected,
        connectionError,
        sendMessage,
        sendAudioMessage,
        sendAudioCapabilities,
    };
}
