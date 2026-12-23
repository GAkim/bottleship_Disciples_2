import { afterEach, describe, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { createTimerExports } from "../../src/worker/modules/mss32/timer";
import { createMSSContext, SMP_DONE, SMP_PLAYING, type MSSContext } from "../../src/worker/modules/mss32/context";
import { invokeEOSCallback } from "../../src/worker/modules/mss32/callbacks";
import { createCoreExports } from "../../src/worker/modules/mss32/core";
import { setStreamStatus } from "../../src/worker/modules/mss32/helpers";
import { createSampleExports } from "../../src/worker/modules/mss32/sample";
import { createStreamExports } from "../../src/worker/modules/mss32/stream";
import type { MSSSample, MSSStream } from "../../src/worker/modules/mss32/types";
import { clearTimerHandler, getTimerHandler } from "../../src/worker/core/scheduler/timer-wheel";
import { TimerKind } from "../../src/worker/core/scheduler/types";

type Posted = { callbackAddr: number; args: number[]; onReturn?: () => void };
const CB = 0x401000, USER = 0x1234;
const system = System.getInstance();
const saved = { scheduler: system.scheduler, process: system.process, isExiting: system.isExiting };
afterEach(() => Object.assign(system, saved));

/** A scheduler whose timer pump is a plain queue; `pump: false` = no pump thread. */
function rig(pump = true) {
    const fires = new Map<number, () => void>();
    let queue: Posted[] = [];
    let nextWheelId = 1;
    const scheduler = {
        timerWheel: {
            add: (_ms: number, _periodic: boolean, kind: TimerKind, owner: number) => {
                const id = nextWheelId++;
                fires.set(id, () => getTimerHandler(kind)!(owner, 0, id));
                return id;
            },
            cancel: (id: number) => fires.delete(id),
        },
        ensureTimerPumpThread: () => {},
        postTimerCallback: (callbackAddr: number, args: number[], onReturn?: () => void) =>
            pump && (queue.push({ callbackAddr, args: [...args], onReturn }), true),
        cancelTimerCallbacks: (m: (cb: Posted) => boolean) => { const n = queue.length; queue = queue.filter((cb) => !m(cb)); return n - queue.length; },
        isTimerCallbackPending: (m: (cb: Posted) => boolean) => queue.some(m),
    };
    Object.assign(system, { scheduler, process: {}, isExiting: false });
    const ctx = { timers: new Map(), nextTimerId: 1, pendingTimerCallbacks: [] } as unknown as MSSContext;
    clearTimerHandler(TimerKind.MSS_TIMER);
    const api = createTimerExports(ctx);
    const call = (name: string, ...args: number[]) => api[name]!({} as never, new Uint8Array(0), args);
    const tick = () => [...fires.values()].forEach((fn) => fn());
    /** Run the pump: deliver every queued callback and report what ran. */
    const drain = () => { const ran = queue; queue = []; ran.forEach((cb) => cb.onReturn?.()); return ran; };
    const h = call("_AIL_register_timer@4", CB);
    call("_AIL_set_timer_user@8", h, USER);
    call("_AIL_set_timer_frequency@8", h, 100);
    return { ctx, call, tick, drain, h, lose: () => { queue = []; } };
}

function endCallbacks(pump = true) {
    const { drain } = rig(pump);
    const mem = new Uint8Array(0x4000);
    const invoked: number[][] = [];
    const ctx = createMSSContext({
        getCurrentMemory: () => mem,
        memory: { free: () => {} },
        dispatcher: { callbackManager: { invokeCallback: (_cb: number, args: number[]) => invoked.push(args) } },
    } as never);
    system.process = ctx.process;
    const sample = { id: 1, handle: 0x1000 } as MSSSample;
    const stream = { id: 65537, handle: 0x2000 } as MSSStream;
    ctx.samples.set(sample.handle, sample);
    ctx.streams.set(stream.handle, stream);
    const api = { ...createCoreExports(ctx), ...createSampleExports(ctx), ...createStreamExports(ctx) };
    const call = (name: string, ...args: number[]) => api[name]!({} as never, mem, args);
    call("_AIL_register_EOS_callback@8", sample.handle, CB);
    call("_AIL_register_stream_callback@8", stream.handle, CB + 4);
    const finish = () => {
        invokeEOSCallback(ctx, sample);
        setStreamStatus(ctx, stream, SMP_PLAYING);
        setStreamStatus(ctx, stream, SMP_DONE);
        setStreamStatus(ctx, stream, SMP_DONE);
    };
    return { ctx, drain, invoked, call, finish, sample, stream };
}

describe("Miles audio completion", () => {
    test("music and effects finish once with one argument even without AIL_serve", () => {
        const r = endCallbacks();
        r.finish();
        expect(r.drain()).toMatchObject([
            { callbackAddr: CB, args: [r.sample.handle] },
            { callbackAddr: CB + 4, args: [r.stream.handle] },
        ]);
        expect(r.ctx.pendingStreamCallbacks).toHaveLength(0);
        expect(r.ctx.pendingEOSCallbacks).toHaveLength(0);
    });

    test("reused samples and closed streams withdraw pending notifications", () => {
        const r = endCallbacks();
        r.finish();
        r.call("_AIL_init_sample@4", r.sample.handle);
        r.call("_AIL_close_stream@4", r.stream.handle);
        expect(r.drain()).toHaveLength(0);
    });

    test("shutdown cancels completions without cancelling unrelated posts with the same arguments", () => {
        const r = endCallbacks();
        r.finish();
        system.scheduler.postTimerCallback(CB, [r.sample.handle]);
        r.call("_AIL_shutdown@0");
        expect(r.drain()).toMatchObject([{ callbackAddr: CB, args: [r.sample.handle] }]);
    });

    test("the fallback invokes one handler per AIL_serve and cancels replaced handlers", () => {
        const r = endCallbacks(false);
        r.finish();
        expect(r.call("_AIL_serve@0")).toMatchObject({ suspendedForCallback: true });
        expect(r.invoked).toEqual([[r.sample.handle]]);
        expect(r.ctx.pendingStreamCallbacks).toHaveLength(1);
        r.call("_AIL_register_stream_callback@8", r.stream.handle, CB + 8);
        expect(r.ctx.pendingStreamCallbacks).toHaveLength(0);
    });
});

describe("MSS32 AIL timer on the timer pump", () => {
    test("posts with the user arg and coalesces ticks until the callback returns", () => {
        const r = rig();
        r.call("_AIL_start_timer@4", r.h);
        r.tick(); r.tick(); r.tick();
        expect(r.drain().map((cb) => [cb.callbackAddr, cb.args[0]])).toEqual([[CB, USER]]);
        r.tick();
        expect(r.drain()).toHaveLength(1);
    });

    test("falls back to the AIL_serve queue without a pump thread", () => {
        const r = rig(false);
        r.call("_AIL_start_timer@4", r.h);
        r.tick(); r.tick();
        expect(r.ctx.pendingTimerCallbacks.map((p) => p.user)).toEqual([USER, USER]);
        r.call("_AIL_stop_timer@4", r.h);
        expect(r.ctx.pendingTimerCallbacks).toHaveLength(0);
    });

    test("no callback after stop; a restart ticks again", () => {
        const r = rig();
        r.call("_AIL_start_timer@4", r.h);
        r.tick();
        r.call("_AIL_stop_timer@4", r.h);
        expect(r.drain()).toHaveLength(0);
        r.call("_AIL_start_timer@4", r.h);
        r.tick();
        expect(r.drain()).toHaveLength(1);
    });

    test("no callback after release", () => {
        const r = rig();
        r.call("_AIL_start_timer@4", r.h);
        r.tick();
        r.call("_AIL_release_timer_handle@4", r.h);
        expect(r.drain()).toHaveLength(0);
    });

    test("a tick lost without returning does not silence the timer", () => {
        const r = rig();
        r.call("_AIL_start_timer@4", r.h);
        r.tick();
        r.lose();
        r.tick();
        expect(r.drain()).toHaveLength(1);
    });
});
