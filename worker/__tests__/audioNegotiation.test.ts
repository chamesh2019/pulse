import { describe, expect, it } from "vitest";
import {
    AudioCapabilities,
    audioConfigsEqual,
    encodeAudioConfigMessage,
    LEGACY_CAPABILITIES,
    negotiateRoomAudioConfig,
    parseAudioCapabilities,
} from "../audioNegotiation";
import { STREAM_TYPES, USER_ID_LENGTH } from "../constants";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const fullCaps: AudioCapabilities = {
    version: 1,
    encode: ["opus", "adpcm-ima", "pcm-int16"],
    decode: ["opus", "adpcm-ima", "pcm-int16"],
    preferredSampleRate: 48000,
    frameDurationMs: 20,
    maxBitrate: 32000,
};

const adpcmOnlyCaps: AudioCapabilities = {
    version: 1,
    encode: ["adpcm-ima", "pcm-int16"],
    decode: ["adpcm-ima", "pcm-int16"],
    preferredSampleRate: 16000,
    frameDurationMs: 20,
    maxBitrate: 32000,
};

describe("worker audio codec negotiation", () => {
    it("selects Opus when all peers support WebCodecs Opus", () => {
        const config = negotiateRoomAudioConfig([fullCaps, { ...fullCaps, maxBitrate: 24000 }]);
        expect(config.codec).toBe("opus");
        expect(config.sampleRate).toBe(48000);
        expect(config.bitrate).toBe(24000);
        expect(config.frameDurationMs).toBe(20);
        expect(config.useLegacyPcm).toBe(false);
        expect(config.commonDecodeCodecs).toEqual(["opus", "adpcm-ima", "pcm-int16"]);
    });

    it("clamps Opus bitrate within safe VoIP bounds", () => {
        const low = negotiateRoomAudioConfig([{ ...fullCaps, maxBitrate: 2000 }]);
        expect(low.bitrate).toBe(12000);

        const high = negotiateRoomAudioConfig([{ ...fullCaps, maxBitrate: 256000 }]);
        expect(high.bitrate).toBe(32000);
    });

    it("downgrades to IMA-ADPCM when any peer lacks Opus decode support", () => {
        const config = negotiateRoomAudioConfig([fullCaps, adpcmOnlyCaps]);
        expect(config.codec).toBe("adpcm-ima");
        expect(config.sampleRate).toBe(16000);
        expect(config.bitrate).toBe(64000);
        expect(config.useLegacyPcm).toBe(false);
        expect(config.commonDecodeCodecs).toEqual(["adpcm-ima", "pcm-int16"]);
    });

    it("keeps Opus room codec when a peer is asymmetric (can decode Opus, can only encode ADPCM)", () => {
        const asymmetricPeer: AudioCapabilities = {
            version: 1,
            encode: ["adpcm-ima", "pcm-int16"],
            decode: ["opus", "adpcm-ima", "pcm-int16"],
            frameDurationMs: 20,
        };
        const config = negotiateRoomAudioConfig([fullCaps, asymmetricPeer]);
        expect(config.codec).toBe("opus");
        expect(config.commonDecodeCodecs).toEqual(["opus", "adpcm-ima", "pcm-int16"]);
    });

    it("falls back to legacy unframed PCM when a legacy client is present", () => {
        const config = negotiateRoomAudioConfig([fullCaps, LEGACY_CAPABILITIES]);
        expect(config.codec).toBe("pcm-int16");
        expect(config.sampleRate).toBe(44100);
        expect(config.useLegacyPcm).toBe(true);
        expect(config.reason).toBe("legacy-client-fallback");
    });

    it("sanitizes capability JSON and rejects malformed payloads", () => {
        const validPayload = encoder.encode(
            JSON.stringify({
                version: 1,
                encode: ["unknown-codec", "opus", "adpcm-ima"],
                decode: ["pcm-int16", "opus"],
                frameDurationMs: 40,
                maxBitrate: 28000,
            })
        );
        const parsed = parseAudioCapabilities(validPayload);
        expect(parsed).toEqual({
            version: 1,
            encode: ["opus", "adpcm-ima"],
            decode: ["opus", "pcm-int16"],
            preferredSampleRate: undefined,
            frameDurationMs: 40,
            maxBitrate: 28000,
            legacy: false,
        });

        expect(parseAudioCapabilities(new Uint8Array(0))).toBeNull();
        expect(parseAudioCapabilities(encoder.encode("{not-json"))).toBeNull();
        expect(parseAudioCapabilities(encoder.encode(JSON.stringify({ decode: [] })))).toBeNull();
    });

    it("encodes AUDIO_CONFIG messages with standard system envelope and compares equality", () => {
        const cfgA = negotiateRoomAudioConfig([fullCaps], "peer-joined");
        const cfgB = negotiateRoomAudioConfig([fullCaps], "peer-left");
        expect(audioConfigsEqual(cfgA, cfgB)).toBe(true);

        const cfgC = negotiateRoomAudioConfig([adpcmOnlyCaps], "peer-joined");
        expect(audioConfigsEqual(cfgA, cfgC)).toBe(false);

        const msg = encodeAudioConfigMessage(cfgA);
        expect(msg[USER_ID_LENGTH]).toBe(STREAM_TYPES.AUDIO_CONFIG);
        const parsed = JSON.parse(decoder.decode(msg.slice(USER_ID_LENGTH + 1)));
        expect(parsed.codec).toBe("opus");
    });
});
