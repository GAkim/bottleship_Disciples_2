import { describe, expect, test } from "bun:test";
import { decodeStreamFile } from "../../src/worker/modules/mss32/audio-decode";
import { createMSSContext, SMP_PLAYING } from "../../src/worker/modules/mss32/context";
import { createSampleExports } from "../../src/worker/modules/mss32/sample";
import type { MSSSample, MSSStream } from "../../src/worker/modules/mss32/types";

// A synthetic WAVE_FORMAT_MPEGLAYER3 image with a fact chunk and odd-length
// payload. The host decoder must receive neither the header nor the pad byte.
const frames = Uint8Array.of(0xff, 0xfb, 0x80, 0x44, 0);
function mp3Wave(channels: number): Uint8Array {
    const data = new Uint8Array(76);
    const view = new DataView(data.buffer);
    const tag = (at: number, name: string, size: number) => {
        data.set(new TextEncoder().encode(name), at);
        view.setUint32(at + 4, size, true);
    };
    tag(0, "RIFF", data.length - 8);
    data.set(new TextEncoder().encode("WAVE"), 8);
    tag(12, "fmt ", 30);
    view.setUint16(20, 0x55, true);
    view.setUint16(22, channels, true);
    view.setUint32(24, 44100, true);
    view.setUint16(32, 1, true);
    tag(50, "fact", 4);
    view.setUint32(58, 22050, true);
    tag(62, "data", frames.length);
    data.set(frames, 70);
    return data;
}

function setup() {
    const mem = new Uint8Array(0x4000);
    const ctx = createMSSContext({ getCurrentMemory: () => mem } as never);
    const voice = { id: 8, handle: 0x1000, volume: 127, pan: 64, loopCount: 1, playbackRate: 1, position: 0 };
    return { mem, ctx, voice };
}

describe("Miles MP3 audio in a WAV container", () => {
    test("a mono effect can reuse a previous PCM sample", () => {
        const { mem, ctx, voice } = setup();
        const sample = { ...voice, decodedData: new Float32Array(10) } as MSSSample;
        ctx.samples.set(sample.handle, sample);
        mem.set(mp3Wave(1), 0x2000);
        const setFile = createSampleExports(ctx)["_AIL_set_sample_file@12"]!;
        expect(setFile({} as never, mem, [sample.handle, 0x2000, -1])).toBe(1);
        expect(sample.fileData).toEqual(frames);
        expect(sample.decodedData).toBeNull();
        expect(sample).toMatchObject({ fileFormat: "mp3", channels: 1, sampleRate: 44100, pcmBytes: 44100 });
    });

    test("a stereo music stream starts when its file arrives and uses the WAV duration", () => {
        const { mem, ctx, voice } = setup();
        const stream = { ...voice, filename: "music.wav", fileData: mp3Wave(2), pendingStart: true } as MSSStream;
        const posted: unknown[] = [];
        const original = self.postMessage;
        try {
            self.postMessage = (msg: unknown) => { posted.push(msg); };
            expect(decodeStreamFile(ctx, stream)).toBe(true);
        } finally {
            self.postMessage = original;
        }
        expect(stream).toMatchObject({ isPlaying: true, pendingStart: false, encodedDurationMs: 500, pcmBytes: 88200 });
        expect(new DataView(mem.buffer).getUint32(stream.handle, true)).toBe(SMP_PLAYING);
        expect(posted).toHaveLength(1);
        expect(posted[0]).toMatchObject({
            type: "audio_play_encoded",
            payload: { id: voice.id, data: frames, mimeType: "audio/mpeg", positionRateHz: 44100 },
        });
    });
});
