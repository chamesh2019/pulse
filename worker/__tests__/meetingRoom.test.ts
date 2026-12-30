import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { AudioCapabilities, NegotiatedAudioConfig } from "../audioNegotiation";
import { STREAM_TYPE_LENGTH, STREAM_TYPES, USER_ID_LENGTH } from "../constants";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeEnvelope(userId: string, streamType: number, payload: Uint8Array): Uint8Array {
    const out = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH + payload.byteLength);
    out.set(encoder.encode(userId));
    out[USER_ID_LENGTH] = streamType;
    out.set(payload, USER_ID_LENGTH + STREAM_TYPE_LENGTH);
    return out;
}

function makeCapabilitiesPacket(userId: string, caps: AudioCapabilities): Uint8Array {
    return makeEnvelope(
        userId,
        STREAM_TYPES.AUDIO_CAPABILITIES,
        encoder.encode(JSON.stringify(caps))
    );
}

function makeJoinPacket(userId: string, username: string): Uint8Array {
    return makeEnvelope(userId, STREAM_TYPES.JOIN_REQUEST, encoder.encode(username));
}

function makeAudioFramePacket(userId: string, bytes: Uint8Array): Uint8Array {
    return makeEnvelope(userId, STREAM_TYPES.AUDIO_FRAME, bytes);
}

interface DecodedSocketEvent {
    streamType: number;
    userId: string;
    payload: Uint8Array;
}

class TestSocketClient {
    readonly ws: WebSocket;
    readonly received: DecodedSocketEvent[] = [];
    private waiters: Array<(msg: DecodedSocketEvent) => void> = [];

    constructor(ws: WebSocket) {
        this.ws = ws;
        ws.binaryType = "arraybuffer";
        ws.accept();
        ws.addEventListener("message", (event) => {
            let bytes: Uint8Array;
            if (event.data instanceof Uint8Array) {
                bytes = event.data;
            } else if (ArrayBuffer.isView(event.data)) {
                bytes = new Uint8Array(
                    event.data.buffer,
                    event.data.byteOffset,
                    event.data.byteLength
                );
            } else if (
                event.data instanceof ArrayBuffer ||
                Object.prototype.toString.call(event.data) === "[object ArrayBuffer]"
            ) {
                bytes = new Uint8Array(event.data as ArrayBuffer);
            } else {
                return;
            }
            const decoded: DecodedSocketEvent = {
                userId: decoder.decode(bytes.slice(0, USER_ID_LENGTH)),
                streamType: bytes[USER_ID_LENGTH],
                payload: bytes.slice(USER_ID_LENGTH + STREAM_TYPE_LENGTH),
            };
            this.received.push(decoded);
            const pending = this.waiters.splice(0, this.waiters.length);
            for (const resolve of pending) {
                resolve(decoded);
            }
        });
    }

    send(data: Uint8Array) {
        this.ws.send(data);
    }

    async waitForStreamType(
        streamType: number,
        predicate?: (ev: DecodedSocketEvent) => boolean,
        startIndex = 0,
        timeoutMs = 2000
    ): Promise<DecodedSocketEvent> {
        const deadline = Date.now() + timeoutMs;
        let scanFrom = startIndex;

        while (true) {
            for (let i = scanFrom; i < this.received.length; i++) {
                const ev = this.received[i];
                if (ev.streamType === streamType && (!predicate || predicate(ev))) {
                    return ev;
                }
            }
            scanFrom = this.received.length;

            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                throw new Error(`Timed out waiting for streamType ${streamType}`);
            }

            await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => {
                    reject(new Error(`Timed out waiting for streamType ${streamType}`));
                }, remaining);
                this.waiters.push(() => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        }
    }

    close() {
        this.ws.close(1000, "done");
    }
}

async function connectRoom(roomName: string, key?: string): Promise<TestSocketClient> {
    const url = key
        ? `https://example.com/ws/room/${roomName}?key=${key}`
        : `https://example.com/ws/room/${roomName}`;
    const res = await exports.default.fetch(url, {
        headers: { Upgrade: "websocket" },
    });
    expect(res.status).toBe(101);
    expect(res.webSocket).toBeTruthy();
    return new TestSocketClient(res.webSocket!);
}

function decodeAudioConfig(ev: DecodedSocketEvent): NegotiatedAudioConfig {
    return JSON.parse(decoder.decode(ev.payload)) as NegotiatedAudioConfig;
}

const OPUS_CAPS: AudioCapabilities = {
    version: 1,
    encode: ["opus", "adpcm-ima", "pcm-int16"],
    decode: ["opus", "adpcm-ima", "pcm-int16"],
    preferredSampleRate: 48000,
    frameDurationMs: 20,
    maxBitrate: 32000,
};

const ADPCM_CAPS: AudioCapabilities = {
    version: 1,
    encode: ["adpcm-ima", "pcm-int16"],
    decode: ["adpcm-ima", "pcm-int16"],
    preferredSampleRate: 16000,
    frameDurationMs: 20,
    maxBitrate: 32000,
};

const USER_A = "11111111-1111-1111-1111-111111111111";
const USER_B = "22222222-2222-2222-2222-222222222222";
const USER_C = "33333333-3333-3333-3333-333333333333";

describe("MeetingRoom Durable Object audio negotiation and relay", () => {
    it("negotiates Opus for capable peers, does not relay capabilities, and relays AUDIO_FRAME packets", async () => {
        const room = `room-opus-${crypto.randomUUID()}`;
        const host = await connectRoom(room, "secret-host-key");
        host.send(makeCapabilitiesPacket(USER_A, OPUS_CAPS));
        host.send(makeJoinPacket(USER_A, "Alice"));

        const hostCfgEv = await host.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);
        expect(decodeAudioConfig(hostCfgEv).codec).toBe("opus");
        expect(decodeAudioConfig(hostCfgEv).useLegacyPcm).toBe(false);

        const guest = await connectRoom(room);
        guest.send(makeCapabilitiesPacket(USER_B, OPUS_CAPS));
        guest.send(makeJoinPacket(USER_B, "Bob"));

        const guestCfgEv = await guest.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);
        expect(decodeAudioConfig(guestCfgEv).codec).toBe("opus");

        // Send a compressed AUDIO_FRAME from Alice -> Bob must receive it untouched
        const dummyFramePayload = new Uint8Array([1, 1, 5, 1, 0, 0, 20, 0, 0, 0, 224, 1, 192, 3, 9, 8, 7]);
        host.send(makeAudioFramePacket(USER_A, dummyFramePayload));

        const relayed = await guest.waitForStreamType(STREAM_TYPES.AUDIO_FRAME);
        expect(relayed.userId).toBe(USER_A);
        expect(relayed.payload).toEqual(dummyFramePayload);

        // Capability control packets should never be relayed to peers
        expect(
            host.received.filter((m) => m.streamType === STREAM_TYPES.AUDIO_CAPABILITIES)
        ).toHaveLength(0);
        expect(
            guest.received.filter((m) => m.streamType === STREAM_TYPES.AUDIO_CAPABILITIES)
        ).toHaveLength(0);

        guest.close();
        host.close();
    });

    it("downgrades to IMA-ADPCM when a non-WebCodecs peer joins and upgrades back to Opus when they leave", async () => {
        const room = `room-fallback-${crypto.randomUUID()}`;
        const host = await connectRoom(room, "host-key");
        host.send(makeCapabilitiesPacket(USER_A, OPUS_CAPS));
        host.send(makeJoinPacket(USER_A, "Alice"));
        await host.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);

        const idxBeforeAdpcmJoin = host.received.length;
        const limitedGuest = await connectRoom(room);
        limitedGuest.send(makeCapabilitiesPacket(USER_B, ADPCM_CAPS));
        limitedGuest.send(makeJoinPacket(USER_B, "SafariLegacy"));

        const downgradeEv = await host.waitForStreamType(
            STREAM_TYPES.AUDIO_CONFIG,
            (ev) => decodeAudioConfig(ev).codec === "adpcm-ima",
            idxBeforeAdpcmJoin
        );
        expect(decodeAudioConfig(downgradeEv).sampleRate).toBe(16000);
        expect(decodeAudioConfig(downgradeEv).useLegacyPcm).toBe(false);

        const guestCfgEv = await limitedGuest.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);
        expect(decodeAudioConfig(guestCfgEv).codec).toBe("adpcm-ima");

        // Limited peer leaves -> room upgrades back to Opus!
        const idxBeforeLeave = host.received.length;
        limitedGuest.close();

        const upgradeEv = await host.waitForStreamType(
            STREAM_TYPES.AUDIO_CONFIG,
            (ev) => decodeAudioConfig(ev).codec === "opus",
            idxBeforeLeave
        );
        expect(decodeAudioConfig(upgradeEv).sampleRate).toBe(48000);

        host.close();
    });

    it("falls back to legacy PCM when a legacy client joins without capabilities and recovers on leave", async () => {
        const room = `room-legacy-${crypto.randomUUID()}`;
        const host = await connectRoom(room, "host-key");
        host.send(makeCapabilitiesPacket(USER_A, OPUS_CAPS));
        host.send(makeJoinPacket(USER_A, "Alice"));
        await host.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);

        // Legacy client sends ONLY JOIN_REQUEST (no AUDIO_CAPABILITIES)
        const idxBeforeLegacyJoin = host.received.length;
        const legacyClient = await connectRoom(room);
        legacyClient.send(makeJoinPacket(USER_B, "OldPulseClient"));

        const legacyCfgEv = await host.waitForStreamType(
            STREAM_TYPES.AUDIO_CONFIG,
            (ev) => decodeAudioConfig(ev).useLegacyPcm === true,
            idxBeforeLegacyJoin
        );
        expect(decodeAudioConfig(legacyCfgEv).codec).toBe("pcm-int16");
        expect(decodeAudioConfig(legacyCfgEv).sampleRate).toBe(44100);

        // Legacy client receives USER_LIST_UPDATE, not AUDIO_CONFIG
        await legacyClient.waitForStreamType(STREAM_TYPES.USER_LIST_UPDATE);
        expect(
            legacyClient.received.filter((m) => m.streamType === STREAM_TYPES.AUDIO_CONFIG)
        ).toHaveLength(0);

        // Legacy client leaves -> room upgrades back to Opus
        const idxBeforeLegacyLeave = host.received.length;
        legacyClient.close();
        const recoveredEv = await host.waitForStreamType(
            STREAM_TYPES.AUDIO_CONFIG,
            (ev) => decodeAudioConfig(ev).codec === "opus" && !decodeAudioConfig(ev).useLegacyPcm,
            idxBeforeLegacyLeave
        );
        expect(decodeAudioConfig(recoveredEv).codec).toBe("opus");

        host.close();
    });

    it("renegotiates mid-call when a peer downgrades its capabilities after runtime decode failure", async () => {
        const room = `room-renegotiate-${crypto.randomUUID()}`;
        const host = await connectRoom(room, "host-key");
        host.send(makeCapabilitiesPacket(USER_A, OPUS_CAPS));
        host.send(makeJoinPacket(USER_A, "Alice"));
        await host.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);

        const guest = await connectRoom(room);
        guest.send(makeCapabilitiesPacket(USER_C, OPUS_CAPS));
        guest.send(makeJoinPacket(USER_C, "Charlie"));
        await guest.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);

        // Charlie hits runtime Opus decoder errors and sends updated capabilities without Opus
        const idxBeforeUpdate = host.received.length;
        guest.send(makeCapabilitiesPacket(USER_C, ADPCM_CAPS));

        const updatedEv = await host.waitForStreamType(
            STREAM_TYPES.AUDIO_CONFIG,
            (ev) => decodeAudioConfig(ev).codec === "adpcm-ima",
            idxBeforeUpdate
        );
        expect(decodeAudioConfig(updatedEv).codec).toBe("adpcm-ima");

        guest.close();
        host.close();
    });

    it("sends current negotiated AUDIO_CONFIG immediately to late joiners", async () => {
        const room = `room-late-join-${crypto.randomUUID()}`;
        const host = await connectRoom(room, "host-key");
        host.send(makeCapabilitiesPacket(USER_A, OPUS_CAPS));
        host.send(makeJoinPacket(USER_A, "Alice"));
        await host.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);

        // Second peer downgrades room to ADPCM
        const adpcmPeer = await connectRoom(room);
        adpcmPeer.send(makeCapabilitiesPacket(USER_B, ADPCM_CAPS));
        adpcmPeer.send(makeJoinPacket(USER_B, "Bob"));
        await adpcmPeer.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);

        // Late Opus-capable joiner connects and must receive current ADPCM room config
        const lateJoiner = await connectRoom(room);
        lateJoiner.send(makeCapabilitiesPacket(USER_C, OPUS_CAPS));
        lateJoiner.send(makeJoinPacket(USER_C, "Charlie"));

        const lateCfgEv = await lateJoiner.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);
        expect(decodeAudioConfig(lateCfgEv).codec).toBe("adpcm-ima");
        expect(decodeAudioConfig(lateCfgEv).sampleRate).toBe(16000);

        lateJoiner.close();
        adpcmPeer.close();
        host.close();
    });

    it("routes only /ws paths to MeetingRoom and rejects guest join on empty rooms with 4004", async () => {
        const nonWs = await exports.default.fetch("https://example.com/meeting/abc");
        expect(nonWs.status).toBe(404);

        const room = `room-empty-${crypto.randomUUID()}`;
        const res = await exports.default.fetch(`https://example.com/ws/room/${room}`, {
            headers: { Upgrade: "websocket" },
        });
        expect(res.status).toBe(101);
        const ws = res.webSocket!;
        ws.accept();

        const closeCode = await new Promise<number>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Timed out waiting for close")), 2000);
            ws.addEventListener("close", (event) => {
                clearTimeout(timer);
                resolve(event.code);
            });
        });
        expect(closeCode).toBe(4004);
    });
});
