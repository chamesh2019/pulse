# Pulse

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![TypeScript](https://img.shields.io/badge/TypeScript-5.0-blue)
![Next.js](https://img.shields.io/badge/Next.js-16.1.2-black)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-orange)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-4.0-38bdf8)

**Pulse** is a high-performance, serverless audio meeting platform. It leverages the global edge network of **Cloudflare Workers** and **Durable Objects** to deliver low-latency, real-time compressed audio streaming, screen sharing, and ephemeral chat without traditional backend servers.

## 🚀 Features

- **🎙️ Compressed Low-Latency Audio**: Uses native **WebCodecs Opus** (`48 kHz`, `20 ms` VoIP frames, DTX & in-band FEC) for **~93% bandwidth reduction** vs raw PCM, with automatic fallback to pure-TypeScript **IMA-ADPCM** (`16 kHz`, **~88% reduction**) and legacy **Int16 PCM**.
- **🤝 Dynamic Codec Negotiation**: The `MeetingRoom` Durable Object automatically negotiates the highest common codec across connected peers, seamlessly downgrades when constrained/legacy clients join, and upgrades back when they leave.
- **🛡️ Packet Loss & Congestion Resilience**: Per-speaker decoding and Web Audio mixing with sequence tracking, packet loss concealment (PLC) for minor gaps, adaptive jitter buffering, and WebSocket send-buffer backpressure protection.
- **📊 Live Audio Telemetry**: Built-in settings popover displaying active codec, sample rate, frame duration, live TX/RX kbps, estimated bandwidth savings vs PCM, and packet-loss counters.
- **⚡ Serverless Edge Architecture**: Runs on Cloudflare Workers and Durable Objects with zero persistent media storage.
- **🖥️ Screen Sharing & Ephemeral Chat**: Live MediaSource screen sharing and text/image room chat.

## 🛠️ Technology Stack

### Frontend (`web/`)
- **Framework**: [Next.js 16](https://nextjs.org/) (App Router) & React 19
- **Language**: TypeScript
- **Styling**: [Tailwind CSS 4](https://tailwindcss.com/)
- **Audio Capture**: Web Audio API `AudioWorklet` (`20 ms` Float32 framing)
- **Audio Compression**:
  - **Primary**: Native [WebCodecs API](https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API) (`AudioEncoder` / `AudioDecoder` with Opus VoIP profile)
  - **Universal Fallback**: Pure-TypeScript self-contained 4-bit **IMA-ADPCM** (`16 kHz` wideband speech)
  - **Legacy Fallback**: Int16 PCM (framed `AUDIO_FRAME` and legacy unframed `AUDIO`)
- **Audio Playback**: Per-speaker Web Audio API mixer (`AudioContext` + adaptive jitter buffer + PLC)
- **Testing**: Vitest

### Backend (`worker/`)
- **Runtime**: [Cloudflare Workers](https://workers.cloudflare.com/)
- **State & Coordination**: [Cloudflare Durable Objects](https://developers.cloudflare.com/durable-objects/) (`MeetingRoom`)
- **Protocol**: Binary WebSocket framing with room-level codec negotiation
- **Testing**: Vitest + `@cloudflare/vitest-plugin`

## 🏗️ Architecture & Audio Protocol

### Streaming Pipeline
1. **Capability Probing & Handshake**: On WebSocket connect, each client probes local WebCodecs `AudioEncoder` and `AudioDecoder` Opus support and sends `AUDIO_CAPABILITIES` immediately before `JOIN_REQUEST`.
2. **Room Negotiation (`MeetingRoom` DO)**: The Durable Object computes the highest-priority codec supported by every connected peer's decoder (`opus` → `adpcm-ima` → `pcm-int16`) and broadcasts `AUDIO_CONFIG`. Clients connecting without `AUDIO_CAPABILITIES` are detected deterministically as legacy PCM-only peers.
3. **Capture & Compression**: `web/public/audio-processor.js` emits `20 ms` `Float32Array` chunks over transferable buffers. The active encoder resamples if needed, compresses the frame, wraps it in a `14-byte` binary header (`STREAM_TYPES.AUDIO_FRAME`), and drops stale frames under WebSocket congestion (`bufferedAmount > 16 KB`).
4. **Edge Relay**: The `MeetingRoom` Durable Object forwards binary audio frames directly to all other connected sockets in the room.
5. **Per-Speaker Decode & Playback**: Receivers maintain an isolated decoder, `uint16` sequence tracker, and playback cursor per `userId`, handling out-of-order drops, 1–3 frame fade concealment (PLC), talkspurt resync on `KEYFRAME`, mid-call codec switches, and runtime codec-failure fallback renegotiation.

### Codec Comparison

| Priority | Codec | Sample Rate / Frame | Typical Wire Bandwidth | Savings vs Raw PCM (`705.6 kbps`) | Browser / Environment Support |
|---|---|---|---|---|---|
| 1 (Primary) | **Opus** (WebCodecs VoIP) | 48 kHz mono / 20 ms | **~52 kbps** active (lower w/ DTX) | **~93%** | Chrome/Edge, Firefox 130+, Safari 26+ (Secure Context) |
| 2 (Fallback) | **IMA-ADPCM** (Pure TS) | 16 kHz mono / 20 ms | **~85 kbps** active (DTX on silence) | **~88%** | Universal (older browsers, non-HTTPS LAN dev, zero WASM) |
| 3 (Legacy) | **Int16 PCM** | 44.1 kHz mono | ~706 kbps | Baseline (0%) | Backward compatibility with legacy Pulse clients |

### Binary Packet Framing

All WebSocket messages share a `37-byte` outer envelope: `[UserId (36B UTF-8 UUID)] [StreamType (1B)] [Payload]`.

- `STREAM_TYPES.AUDIO (1)`: Legacy unframed Int16LE PCM payload (`44.1 kHz`, mono).
- `STREAM_TYPES.AUDIO_FRAME (9)`: Self-describing `14-byte` header followed by compressed payload:
  ```text
  [0]      version (uint8 = 1)
  [1]      codecId (uint8: 0 = PCM_INT16, 1 = OPUS, 2 = ADPCM_IMA)
  [2]      flags (uint8 bitmask: 0x01 = KEYFRAME, 0x02 = DTX, 0x04 = FEC)
  [3]      channels (uint8: 1 or 2)
  [4..5]   sequence (uint16 LE)
  [6..9]   timestampMs (uint32 LE)
  [10..11] sampleRateDiv100 (uint16 LE, e.g. 480 = 48000 Hz, 160 = 16000 Hz)
  [12..13] sampleCount (uint16 LE, e.g. 960 or 320)
  [14..]   encoded audio payload
  ```
- `STREAM_TYPES.AUDIO_CAPABILITIES (10)`: Client → Room JSON describing supported `encode[]` / `decode[]` codecs, frame duration, and max bitrate (consumed by `MeetingRoom`, not relayed to peers).
- `STREAM_TYPES.AUDIO_CONFIG (11)`: Room → Client JSON broadcasting the negotiated room codec, `commonDecodeCodecs`, sample rate, bitrate, frame duration, and `useLegacyPcm`.

## 📂 Project Structure

```bash
pulse/
├── web/                              # Next.js Frontend
│   ├── app/
│   │   ├── meeting/[mid]/page.tsx    # Meeting room page
│   │   └── page.tsx                  # Landing / Join / Host page
│   ├── components/
│   │   ├── audioHandler.tsx          # Dock controls & live audio telemetry popover
│   │   ├── Chat.tsx                  # Ephemeral text & image chat
│   │   ├── ScreenSharePlayer.tsx     # MediaSource screen share playback
│   │   └── constants.ts              # Shared protocol & audio constants
│   ├── hooks/
│   │   ├── useAudioController.ts     # Mic capture, encoding, playback & stats
│   │   ├── useMeetingSocket.ts       # WebSocket lifecycle, handshake & backpressure
│   │   └── useScreenShare.ts         # Screen share capture
│   ├── modules/
│   │   ├── protocol.ts               # Binary packet encoders & parsers
│   │   └── audio/
│   │       ├── adpcm.ts              # Pure-TS self-contained 4-bit IMA-ADPCM codec
│   │       ├── capabilities.ts       # WebCodecs capability probing & fallback helpers
│   │       ├── codecs.ts             # Unified Opus / IMA-ADPCM / PCM encoder & decoder adapters
│   │       ├── framing.ts            # 14-byte audio frame serialization & sequence math
│   │       ├── receiver.ts           # Per-speaker receiver, PLC & Web Audio sink
│   │       ├── resampler.ts          # Float32 resampling, Int16 conversion & RMS
│   │       ├── types.ts              # Audio protocol & telemetry types
│   │       └── __tests__/            # Vitest suites (framing, codecs, receiver/PLC)
│   ├── public/
│   │   └── audio-processor.js        # AudioWorklet capture processor (20 ms Float32 frames)
│   ├── vitest.config.mts
│   └── package.json
└── worker/                           # Cloudflare Worker Backend
    ├── src/
    │   ├── index.ts                  # Worker entry & room router
    │   ├── meetingRoom.ts            # Durable Object room relay & codec negotiation
    │   ├── audioNegotiation.ts       # Room codec intersection & fallback negotiation
    │   ├── constants.ts              # Worker stream type constants
    │   └── __tests__/                # Vitest + Cloudflare runtime DO integration tests
    ├── vitest.config.ts
    ├── wrangler.toml
    └── package.json
```

## ⚡ Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) (v20+)
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/install-and-update/) (`npx wrangler` included in `worker/`)
- Cloudflare Account (for deployment)

### Installation

1. **Clone the repository**
   ```bash
   git clone https://github.com/chamesh2019/pulse.git
   cd pulse
   ```

2. **Setup Backend (Worker)**
   ```bash
   cd worker
   npm install

   # Start local development server (http://localhost:8787)
   npm run dev
   ```

3. **Setup Frontend (Web)**
   Open a new terminal:
   ```bash
   cd web
   npm install
   ```

4. **Configure Environment**
   Create a `.env.local` file in the `web` directory:
   ```env
   NEXT_PUBLIC_API_URL=ws://localhost:8787
   ```

5. **Start Frontend**
   ```bash
   npm run dev
   ```
   Visit `http://localhost:3000`.

## 🧪 Testing

Both frontend audio modules and backend Durable Object negotiation have automated Vitest test suites:

```bash
# Run frontend framing, codec compression, compatibility & packet-loss tests
cd web
npm test

# Run Cloudflare Worker & Durable Object negotiation integration tests
cd worker
npm test
```

## 🚀 Deployment

### Backend
Deploy your worker to Cloudflare:
```bash
cd worker
npx wrangler deploy
```

### Frontend
Deploy your Next.js app (Vercel, Cloudflare Pages/Workers, etc.). Update `NEXT_PUBLIC_API_URL` in your production environment to point to your deployed Worker URL (e.g., `wss://pulse.yourname.workers.dev`).

## 🤝 Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

## 📄 License

This project is licensed under the MIT License.
