import { expect, test } from "bun:test";
import { AudioEngine } from "../../src/audio/audio-engine";

test("late events and a rejected play from a replaced voice leave its successor playing", async () => {
    const instances: Voice[] = [];
    class Voice extends EventTarget {
        src = "";
        paused = false;
        constructor() { super(); instances.push(this); }
        pause() { this.paused = true; }
        play() { return this.started.promise; }
        started = Promise.withResolvers<void>();
    }

    const engine = new AudioEngine();
    const node = () => ({
        gain: { value: 1 }, pan: { value: 0 },
        connect: (target: unknown) => target, disconnect() {},
    });
    Object.assign(engine, {
        ensureReady: async () => {},
        context: { state: "running", createMediaElementSource: node, createGain: node, createStereoPanner: node },
    });
    const status: string[] = [];
    engine.onStatusChange = (_, state) => status.push(state);
    engine.onEnded = () => status.push("ended");
    const payload = { id: 8, volume: 1, mimeType: "audio/mpeg", data: new Uint8Array(8) };
    const original = Object.getOwnPropertyDescriptor(globalThis, "Audio");
    Object.defineProperty(globalThis, "Audio", { value: Voice, configurable: true });
    try {
        const first = engine.playEncoded(payload);
        await Promise.resolve();
        const second = engine.playEncoded(payload);
        await Promise.resolve();
        const [old, current] = instances;
        expect(old!.paused).toBe(true);
        old!.dispatchEvent(new Event("error"));
        old!.dispatchEvent(new Event("ended"));
        old!.started.reject(new Error("superseded"));
        await first;
        current!.started.resolve();
        await second;
        expect(current!.paused).toBe(false);
        expect(status).toEqual(["started"]);
        current!.dispatchEvent(new Event("ended"));
        expect(status).toEqual(["started", "ended"]);
    } finally {
        engine.stop(payload.id);
        if (original) Object.defineProperty(globalThis, "Audio", original);
        else Reflect.deleteProperty(globalThis, "Audio");
    }
});
