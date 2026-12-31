import { DurableObject } from "cloudflare:workers";
import {
    AudioCapabilities,
    audioConfigsEqual,
    defaultAudioConfig,
    encodeAudioConfigMessage,
    LEGACY_CAPABILITIES,
    NegotiatedAudioConfig,
    negotiateRoomAudioConfig,
    parseAudioCapabilities,
} from "./audioNegotiation";
import { STREAM_TYPE_LENGTH, STREAM_TYPES, USER_ID_LENGTH } from "./constants";
import {
    defaultVideoConfig,
    encodeKeyframeRequestMessage,
    encodeVideoConfigMessage,
    LEGACY_VIDEO_CAPABILITIES,
    NegotiatedVideoConfig,
    negotiateRoomVideoConfig,
    parseVideoCapabilities,
    VideoCapabilities,
    videoConfigsEqual,
} from "./videoNegotiation";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const KEYFRAME_REQUEST_MIN_INTERVAL_MS = 500;

function toUint8Array(data: unknown): Uint8Array | null {
    if (data instanceof Uint8Array) return data;
    if (ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    if (
        data instanceof ArrayBuffer ||
        Object.prototype.toString.call(data) === "[object ArrayBuffer]"
    ) {
        return new Uint8Array(data as ArrayBuffer);
    }
    return null;
}

export class MeetingRoom extends DurableObject<unknown> {

    sessions: Set<WebSocket> = new Set();
    users: Map<WebSocket, { userID: string; username: string }> = new Map();
    audioCapabilities: Map<WebSocket, AudioCapabilities> = new Map();
    videoCapabilities: Map<WebSocket, VideoCapabilities> = new Map();
    currentAudioConfig: NegotiatedAudioConfig = defaultAudioConfig("initial");
    currentVideoConfig: NegotiatedVideoConfig = defaultVideoConfig("initial");

    // Dedicated video media sockets (channel=video&userId=<uuid>) to isolate video bursts from audio TCP queue
    videoSessionsByUserId: Map<string, WebSocket> = new Map();
    videoSessionToUserId: Map<WebSocket, string> = new Map();

    constructor(ctx: DurableObjectState, env: unknown) {
        super(ctx, env);
    }

    hostKey: string | null = null;

    screenShareInitSegment: Uint8Array | null = null;
    activeScreenShareUserId: string | null = null;
    activeScreenShareMimeType: string | null = null;
    activeScreenShareMode: "webcodecs" | "mse" | null = null;
    activeScreenShareSession: WebSocket | null = null;
    lastKeyframeForwardMs = 0;

    async fetch(request: Request): Promise<Response> {
        if (request.method === "OPTIONS") {
            return new Response(null, {
                headers: {
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
                    "Access-Control-Allow-Headers": "Content-Type",
                }
            });
        }

        if (request.headers.get("Upgrade") !== "websocket") {
            return new Response("Method not allowed", { status: 405 });
        }

        const url = new URL(request.url);
        const key = url.searchParams.get("key");
        const channel = url.searchParams.get("channel");
        const channelUserId = url.searchParams.get("userId");

        // Dedicated video channel attaches to an already-active room without affecting room creation/user lists
        if (channel === "video") {
            if (this.sessions.size === 0 || !channelUserId || channelUserId.length !== USER_ID_LENGTH) {
                const { 0: client, 1: server } = new WebSocketPair();
                server.accept();
                server.close(4004, "Room not found");
                return new Response(null, { status: 101, webSocket: client });
            }

            const { 0: client, 1: server } = new WebSocketPair();
            this.handleVideoChannelSession(server, channelUserId);
            return new Response(null, { status: 101, webSocket: client });
        }

        // Room Existence / Creation Logic for primary control/audio socket
        if (this.sessions.size === 0) {
            if (key) {
                this.hostKey = key;
                console.log("Room created by host with key");
            } else {
                console.log("Rejecting guest join for empty room");
                const { 0: client, 1: server } = new WebSocketPair();
                server.accept();
                server.close(4004, "Room not found");
                return new Response(null, { status: 101, webSocket: client });
            }
        }

        const { 0: client, 1: server } = new WebSocketPair();
        this.handleSession(server);

        return new Response(null, {
            status: 101,
            webSocket: client,
        });
    }

    private handleVideoChannelSession(session: WebSocket, userId: string): void {
        session.binaryType = "arraybuffer";
        session.accept();

        const previous = this.videoSessionsByUserId.get(userId);
        if (previous && previous !== session) {
            this.videoSessionToUserId.delete(previous);
            try {
                previous.close(1000, "Replaced by new video channel");
            } catch {
                // Ignore
            }
        }

        this.videoSessionsByUserId.set(userId, session);
        this.videoSessionToUserId.set(session, userId);

        session.addEventListener("message", (event) => {
            const data = toUint8Array(event.data);
            if (data) {
                this.handleVideoMediaPacket(userId, data);
            } else if (event.data instanceof Blob) {
                void event.data.arrayBuffer().then((buf) => {
                    this.handleVideoMediaPacket(userId, new Uint8Array(buf));
                });
            }
        });

        session.addEventListener("close", () => {
            this.videoSessionToUserId.delete(session);
            if (this.videoSessionsByUserId.get(userId) === session) {
                this.videoSessionsByUserId.delete(userId);
            }
        });
    }

    private handleVideoMediaPacket(senderUserId: string, data: Uint8Array): void {
        if (data.byteLength < USER_ID_LENGTH + STREAM_TYPE_LENGTH) {
            return;
        }
        const streamType = data[USER_ID_LENGTH];
        const buffer = data.slice(USER_ID_LENGTH + STREAM_TYPE_LENGTH);

        if (streamType === STREAM_TYPES.VIDEO_FRAME) {
            this.recordActiveSharer(senderUserId, "webcodecs");
            this.relayVideoToPeers(senderUserId, data);
        } else if (streamType === STREAM_TYPES.SCREEN_SHARE) {
            this.recordActiveSharer(senderUserId, "mse");
            if (!this.screenShareInitSegment) {
                this.screenShareInitSegment = buffer;
            }
            this.relayVideoToPeers(senderUserId, data);
        }
    }

    private recordActiveSharer(userId: string, mode: "webcodecs" | "mse"): void {
        if (this.activeScreenShareUserId !== userId || this.activeScreenShareMode !== mode) {
            this.activeScreenShareUserId = userId;
            this.activeScreenShareMode = mode;
            if (mode === "webcodecs") {
                this.screenShareInitSegment = null;
            }
        }
        // Keep control session pointer fresh for keyframe requests
        for (const [ws, user] of this.users.entries()) {
            if (user.userID === userId) {
                this.activeScreenShareSession = ws;
                break;
            }
        }
    }

    private relayVideoToPeers(senderUserId: string, data: Uint8Array): void {
        for (const [primaryWs, user] of this.users.entries()) {
            if (user.userID === senderUserId) continue;
            const dedicatedWs = this.videoSessionsByUserId.get(user.userID);
            if (dedicatedWs && dedicatedWs.readyState === WebSocket.OPEN) {
                this.safeSend(dedicatedWs, data);
            } else {
                this.safeSend(primaryWs, data);
            }
        }
    }

    handleSession(session: WebSocket) {
        session.binaryType = "arraybuffer";
        session.accept();
        this.sessions.add(session);

        session.addEventListener("message", (event) => {
            const data = toUint8Array(event.data);
            if (data) {
                this.handleBinaryMessage(session, data);
            } else if (event.data instanceof Blob) {
                void event.data.arrayBuffer().then((buf) => {
                    this.handleBinaryMessage(session, new Uint8Array(buf));
                });
            }
        });

        session.addEventListener("close", () => {
            const user = this.users.get(session);
            if (user) {
                const videoWs = this.videoSessionsByUserId.get(user.userID);
                if (videoWs) {
                    this.videoSessionsByUserId.delete(user.userID);
                    this.videoSessionToUserId.delete(videoWs);
                    try {
                        videoWs.close(1000, "Primary session closed");
                    } catch {
                        // Ignore
                    }
                }
            }

            if (user && user.userID === this.activeScreenShareUserId) {
                console.log("Active sharer disconnected:", user.userID);
                this.clearActiveScreenShare();

                const userIdBytes = textEncoder.encode(user.userID);
                const stopMsg = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH);
                stopMsg.set(userIdBytes);
                stopMsg[USER_ID_LENGTH] = STREAM_TYPES.SCREEN_SHARE_STOP;

                this.sessions.forEach((ws) => {
                    if (ws !== session) {
                        this.safeSend(ws, stopMsg);
                    }
                });
            }

            this.sessions.delete(session);
            this.users.delete(session);
            this.audioCapabilities.delete(session);
            this.videoCapabilities.delete(session);

            this.renegotiateAudioConfig("peer-left");
            this.renegotiateVideoConfig("peer-left");
            this.broadcastUserList();
        });
    }

    private clearActiveScreenShare(): void {
        this.activeScreenShareUserId = null;
        this.activeScreenShareMimeType = null;
        this.activeScreenShareMode = null;
        this.activeScreenShareSession = null;
        this.screenShareInitSegment = null;
    }

    private forwardKeyframeRequest(requesterUserId: string, force = false): void {
        if (!this.activeScreenShareSession || this.activeScreenShareMode !== "webcodecs") {
            return;
        }
        const now = Date.now();
        if (!force && now - this.lastKeyframeForwardMs < KEYFRAME_REQUEST_MIN_INTERVAL_MS) {
            return;
        }
        this.lastKeyframeForwardMs = now;
        this.safeSend(
            this.activeScreenShareSession,
            encodeKeyframeRequestMessage(requesterUserId)
        );
    }

    private handleBinaryMessage(session: WebSocket, data: Uint8Array): void {
        if (data.byteLength < USER_ID_LENGTH + STREAM_TYPE_LENGTH) {
            return;
        }

        const userIdBytes = data.slice(0, USER_ID_LENGTH);
        const streamType = data[USER_ID_LENGTH];
        const buffer = data.slice(USER_ID_LENGTH + STREAM_TYPE_LENGTH);

        const userId = textDecoder.decode(userIdBytes);

        if (streamType === STREAM_TYPES.AUDIO_CAPABILITIES) {
            const parsedCaps = parseAudioCapabilities(buffer);
            if (parsedCaps) {
                this.audioCapabilities.set(session, parsedCaps);
                if (this.users.has(session)) {
                    this.renegotiateAudioConfig("capabilities-updated", session);
                }
            }
            return;
        }

        if (streamType === STREAM_TYPES.VIDEO_CAPABILITIES) {
            const parsedCaps = parseVideoCapabilities(buffer);
            if (parsedCaps) {
                this.videoCapabilities.set(session, parsedCaps);
                if (this.users.has(session)) {
                    this.renegotiateVideoConfig("capabilities-updated", session);
                }
            }
            return;
        }

        if (streamType === STREAM_TYPES.VIDEO_KEYFRAME_REQUEST) {
            this.forwardKeyframeRequest(userId);
            return;
        }

        if (streamType === STREAM_TYPES.JOIN_REQUEST) {
            const username = textDecoder.decode(buffer);
            this.users.set(session, { userID: userId, username });

            // Modern clients send AUDIO_CAPABILITIES & VIDEO_CAPABILITIES before JOIN_REQUEST.
            // Absence of capabilities indicates a legacy peer.
            if (!this.audioCapabilities.has(session)) {
                this.audioCapabilities.set(session, LEGACY_CAPABILITIES);
            }
            if (!this.videoCapabilities.has(session)) {
                this.videoCapabilities.set(session, LEGACY_VIDEO_CAPABILITIES);
            }

            console.log("User joined", userId, username);

            this.renegotiateAudioConfig("peer-joined", session);
            this.renegotiateVideoConfig("peer-joined", session);

            if (this.activeScreenShareUserId) {
                const senderIdBytes = textEncoder.encode(this.activeScreenShareUserId);

                if (this.activeScreenShareMimeType) {
                    const mimeBytes = textEncoder.encode(this.activeScreenShareMimeType);
                    const startMsg = new Uint8Array(
                        USER_ID_LENGTH + STREAM_TYPE_LENGTH + mimeBytes.length
                    );
                    startMsg.set(senderIdBytes);
                    startMsg[USER_ID_LENGTH] = STREAM_TYPES.SCREEN_SHARE_START;
                    startMsg.set(mimeBytes, USER_ID_LENGTH + STREAM_TYPE_LENGTH);
                    this.safeSend(session, startMsg);
                }

                if (this.activeScreenShareMode === "webcodecs") {
                    // Request an immediate keyframe from the sharer so the late joiner renders right away
                    this.forwardKeyframeRequest(userId, true);
                } else if (this.screenShareInitSegment) {
                    const initMsg = new Uint8Array(
                        USER_ID_LENGTH + STREAM_TYPE_LENGTH + this.screenShareInitSegment.length
                    );
                    initMsg.set(senderIdBytes);
                    initMsg[USER_ID_LENGTH] = STREAM_TYPES.SCREEN_SHARE;
                    initMsg.set(this.screenShareInitSegment, USER_ID_LENGTH + STREAM_TYPE_LENGTH);

                    console.log("Sending cached screen share init segment to new user");
                    this.safeSend(session, initMsg);
                }
            }

            this.broadcastUserList();
            return;
        }

        if (streamType === STREAM_TYPES.VIDEO_FRAME) {
            this.activeScreenShareSession = session;
            this.recordActiveSharer(userId, "webcodecs");
            this.relayVideoToPeers(userId, data);
            return;
        }

        if (streamType === STREAM_TYPES.SCREEN_SHARE) {
            this.activeScreenShareSession = session;
            if (this.activeScreenShareUserId !== userId || this.activeScreenShareMode !== "mse") {
                console.log("New MSE screen share started by", userId);
                this.activeScreenShareUserId = userId;
                this.activeScreenShareMode = "mse";
                this.screenShareInitSegment = buffer;
            } else if (!this.screenShareInitSegment) {
                this.screenShareInitSegment = buffer;
            }
            this.relayVideoToPeers(userId, data);
            return;
        }

        if (streamType === STREAM_TYPES.SCREEN_SHARE_START) {
            const mimeType = textDecoder.decode(buffer);
            console.log("Screen share started by", userId, "with mime", mimeType);
            this.activeScreenShareUserId = userId;
            this.activeScreenShareSession = session;
            this.activeScreenShareMimeType = mimeType;
            this.activeScreenShareMode = mimeType.startsWith("webcodecs:") ? "webcodecs" : "mse";
            this.screenShareInitSegment = null;
        } else if (streamType === STREAM_TYPES.SCREEN_SHARE_STOP) {
            if (this.activeScreenShareUserId === userId) {
                console.log("Screen share stopped by", userId);
                this.clearActiveScreenShare();
            }
        }

        this.sessions.forEach((ws) => {
            if (ws !== session) {
                this.safeSend(ws, data);
            }
        });
    }

    private safeSend(ws: WebSocket, data: ArrayBuffer | Uint8Array): void {
        if (ws.readyState === WebSocket.OPEN) {
            try {
                ws.send(data);
            } catch (err) {
                console.error("Failed to send WebSocket message:", err);
            }
        }
    }

    private renegotiateAudioConfig(reason: string, notifySession?: WebSocket): void {
        const activeCaps: AudioCapabilities[] = [];
        for (const ws of this.users.keys()) {
            const caps = this.audioCapabilities.get(ws);
            if (caps) {
                activeCaps.push(caps);
            }
        }

        const nextConfig = negotiateRoomAudioConfig(activeCaps, reason);
        const changed = !audioConfigsEqual(this.currentAudioConfig, nextConfig);
        this.currentAudioConfig = nextConfig;

        const configMsg = encodeAudioConfigMessage(nextConfig);

        if (changed) {
            this.sessions.forEach((ws) => {
                const caps = this.audioCapabilities.get(ws);
                if (!caps?.legacy) {
                    this.safeSend(ws, configMsg);
                }
            });
        } else if (notifySession) {
            const caps = this.audioCapabilities.get(notifySession);
            if (!caps?.legacy) {
                this.safeSend(notifySession, configMsg);
            }
        }
    }

    private renegotiateVideoConfig(reason: string, notifySession?: WebSocket): void {
        const activeCaps: VideoCapabilities[] = [];
        for (const ws of this.users.keys()) {
            const caps = this.videoCapabilities.get(ws);
            if (caps) {
                activeCaps.push(caps);
            }
        }

        const nextConfig = negotiateRoomVideoConfig(activeCaps, reason);
        const changed = !videoConfigsEqual(this.currentVideoConfig, nextConfig);
        this.currentVideoConfig = nextConfig;

        const configMsg = encodeVideoConfigMessage(nextConfig);

        if (changed) {
            this.sessions.forEach((ws) => {
                const caps = this.videoCapabilities.get(ws);
                if (!caps?.legacy) {
                    this.safeSend(ws, configMsg);
                }
            });
        } else if (notifySession) {
            const caps = this.videoCapabilities.get(notifySession);
            if (!caps?.legacy) {
                this.safeSend(notifySession, configMsg);
            }
        }
    }

    broadcastUserList() {
        const users = Array.from(this.users.values());

        console.log("Broadcasting user list to", this.users.size, "users");

        let totalSize = USER_ID_LENGTH + STREAM_TYPE_LENGTH + 1;
        const userBuffers: { id: Uint8Array; nameBytes: Uint8Array }[] = [];

        for (const u of users) {
            userBuffers.push({
                id: textEncoder.encode(u.userID),
                nameBytes: textEncoder.encode(u.username)
            });
        }

        for (const u of userBuffers) {
            totalSize += USER_ID_LENGTH + 1 + u.nameBytes.length;
        }

        const response = new Uint8Array(totalSize);
        let offset = 0;

        const systemId = new Uint8Array(USER_ID_LENGTH);

        response.set(systemId, offset);
        offset += USER_ID_LENGTH;

        response[offset] = STREAM_TYPES.USER_LIST_UPDATE;
        offset += STREAM_TYPE_LENGTH;

        response[offset] = users.length;
        offset += 1;

        for (const u of userBuffers) {
            response.set(u.id, offset);
            offset += USER_ID_LENGTH;

            response[offset] = u.nameBytes.length;
            offset += 1;

            response.set(u.nameBytes, offset);
            offset += u.nameBytes.length;
        }

        this.sessions.forEach((ws) => {
            this.safeSend(ws, response);
        });
    }
}
