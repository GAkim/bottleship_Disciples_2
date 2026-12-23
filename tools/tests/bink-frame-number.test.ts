import { expect, spyOn, test } from "bun:test";
import { videoEngine } from "../../src/video/video-engine";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { BINK_LAYOUT_V1 as layout } from "../../src/worker/modules/bink-struct";
import { BinkW32 } from "../../src/worker/modules/binkw32";

test("HBINK advances from frame 1 even when the guest only decodes changed frames", async () => {
    const bink = new BinkW32();
    const mem = new Uint8Array(0x20000);
    const handle = 0x10000;
    mem.set(new TextEncoder().encode("intro.bik\0"), 0x100);
    bink.initialize({ getCurrentMemory: () => mem, memory: { alloc: () => handle } } as never);
    Object.assign(bink, {
        ensureLayout: async () => {},
        readVfsFile: async () => new TextEncoder().encode("BIKi"),
    });
    const routing = System.getInstance().videoRouting;
    let decoded = 0;
    const spies = [
        spyOn(Mem, "writeUint32").mockReturnValue(false), // use the module's direct-memory fallback
        spyOn(videoEngine, "open").mockResolvedValue(1),
        spyOn(videoEngine, "getInfo").mockImplementation(() => ({
            width: 8, height: 8, fps: 15, frameCount: 3, currentFrame: decoded,
        } as ReturnType<typeof videoEngine.getInfo>)),
        spyOn(videoEngine, "getAudioSab").mockReturnValue(null),
        spyOn(videoEngine, "nextFrame").mockImplementation(() => {}),
        spyOn(videoEngine, "gotoFrame").mockImplementation(() => { decoded = 0; }),
        spyOn(routing, "openSession").mockImplementation(() => {}),
        spyOn(routing, "onFrameFinalize").mockImplementation(() => {}),
    ];
    try {
        const ctx = {} as never;
        const header = new DataView(mem.buffer, handle);
        expect(await bink.exports["_BinkOpen@8"]!(ctx, mem, [0x100, 0])).toBe(handle);
        for (const frame of [1, 2, 3]) {
            expect(header.getUint32(layout.frameNum, true)).toBe(frame);
            expect(header.getUint32(layout.lastFrameNum!, true)).toBe(frame - 1);
            decoded++;
            bink.exports["_BinkNextFrame@4"]!(ctx, mem, [handle]);
        }
        expect(header.getUint32(layout.frameNum, true)).toBe(1);
        expect(header.getUint32(layout.lastFrameNum!, true)).toBe(3);
        expect(videoEngine.gotoFrame).toHaveBeenCalledWith(1, 0);
    } finally {
        for (const spy of spies) spy.mockRestore();
    }
});
