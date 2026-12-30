export const STREAM_TYPES = {
    AUDIO: 1,
    VIDEO: 2,
    USER_LIST_UPDATE: 3,
    JOIN_REQUEST: 4,
    SCREEN_SHARE: 5,
    SCREEN_SHARE_STOP: 6,
    SCREEN_SHARE_START: 7,
    CHAT: 8,
    AUDIO_FRAME: 9,
    AUDIO_CAPABILITIES: 10,
    AUDIO_CONFIG: 11,
} as const;

export const CHAT_SUBTYPES = {
    TEXT: 0,
    IMAGE: 1
} as const;

export const AUDIO_CODEC_IDS = {
    PCM_INT16: 0,
    OPUS: 1,
    ADPCM_IMA: 2,
} as const;

export const AUDIO_FRAME_FLAGS = {
    NONE: 0,
    KEYFRAME: 0x01,
    DTX: 0x02,
    FEC: 0x04,
} as const;

export const AUDIO_PROTOCOL_VERSION = 1;
export const AUDIO_FRAME_HEADER_LENGTH = 14;
export const MAX_AUDIO_BUFFERED_BYTES = 16 * 1024;

export const USER_ID_LENGTH = 36;
export const STREAM_TYPE_LENGTH = 1;
