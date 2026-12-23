import { Logger, LogCategory } from "../../core/logger";
import { MSSContext } from "./context";
import { MSSSample } from "./types";
import { System } from "../../core/system";

type PendingEnd = { callback: number; handle: number };

// The pump is shared with timers and thread-pool work. Use the return hook's
// identity to withdraw only Miles completions, even after guest memory is freed.
function onEndCallbackReturn(): void {}

/** Both AILSAMPLECB and AILSTREAMCB take one stdcall argument, the handle.
 * Some callers rely on background delivery without calling AIL_serve.
 * Use the same guest thread as Miles timers, with AIL_serve as a fallback. */
export function postEndCallback(ctx: MSSContext, handle: number, callback: number, fallback: PendingEnd[]): void {
    const system = System.getInstance();
    if (system.process === ctx.process) {
        if (system.isExiting) return;
        if (system.scheduler?.postTimerCallback(callback, [handle], onEndCallbackReturn)) return;
    }
    fallback.push({ callback, handle });
}

/** Drop completions for one reused handle, or for the whole driver on shutdown. */
export function cancelEndCallbacks(ctx: MSSContext, handle?: number): void {
    const system = System.getInstance();
    if (system.process === ctx.process) {
        system.scheduler?.cancelTimerCallbacks(cb =>
            cb.onReturn === onEndCallbackReturn && (handle === undefined || cb.args?.[0] === handle));
    }
    for (const queue of [ctx.pendingEOSCallbacks, ctx.pendingStreamCallbacks]) {
        for (let i = queue.length - 1; i >= 0; i--) {
            if (handle === undefined || queue[i].handle === handle) queue.splice(i, 1);
        }
    }
}

export function clearStreamCallback(ctx: MSSContext, handle: number): void {
    if (ctx.streamCallbacks.delete(handle)) cancelEndCallbacks(ctx, handle);
}

export function invokeEOSCallback(ctx: MSSContext, sample: MSSSample): void {
    const mem = ctx.process.getCurrentMemory();
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const callback = view.getUint32(sample.handle + 0x4C, true);
    if (!callback || callback === 0xFFFFFFFF) return;
    postEndCallback(ctx, sample.handle, callback, ctx.pendingEOSCallbacks);
}

/**
 * Process pending timer callbacks that were queued from the scheduler timer wheel.
 * Called during _AIL_serve@0 when CPU state is stable.
 * Only processes ONE callback per call to avoid re-entrancy issues.
 */
export function processPendingTimerCallbacks(ctx: MSSContext): boolean {
    if (ctx.pendingTimerCallbacks.length === 0) return false;

    const cm = ctx.process?.dispatcher?.callbackManager;
    if (!cm) return false;

    const pending = ctx.pendingTimerCallbacks.shift();
    if (!pending) return false;

    try {
        cm.invokeCallback(pending.callback, [pending.user], 0);
        Logger.verbose(LogCategory.SYSTEM,
            `MSS32: Processed timer callback 0x${pending.callback.toString(16)} (${ctx.pendingTimerCallbacks.length} remaining)`);
        return true;
    } catch (e) {
        Logger.warn(LogCategory.SYSTEM, `MSS32: Timer callback invoke failed: ${e}`);
        return false;
    }
}

/**
 * Process one pending stream callback (AIL_register_stream_callback), queued when an
 * incrementally fed stream reached the end of its source outside a guest call chain.
 * Miles declares AILSTREAMCB as one argument, HSTREAM — do not pass a second.
 */
export function processPendingStreamCallbacks(ctx: MSSContext): boolean {
    if (ctx.pendingStreamCallbacks.length === 0) return false;

    const cm = ctx.process?.dispatcher?.callbackManager;
    if (!cm) return false;

    const pending = ctx.pendingStreamCallbacks.shift();
    if (!pending) return false;

    try {
        cm.invokeCallback(pending.callback, [pending.handle], 0);
        return true;
    } catch (e) {
        Logger.warn(LogCategory.SYSTEM, `MSS32: stream callback invoke failed: ${e}`);
        return false;
    }
}

/**
 * Process pending EOS callbacks that were queued from the scheduler timer wheel.
 * Called during _AIL_serve@0 when CPU state is stable.
 * Only processes ONE callback per call to avoid re-entrancy issues.
 */
export function processPendingEOSCallbacks(ctx: MSSContext): boolean {
    if (ctx.pendingEOSCallbacks.length === 0) return false;

    const cm = ctx.process?.dispatcher?.callbackManager;
    if (!cm) return false;

    const pending = ctx.pendingEOSCallbacks.shift();
    if (!pending) return false;

    try {
        cm.invokeCallback(pending.callback, [pending.handle], 0);
        Logger.verbose(LogCategory.SYSTEM,
            `MSS32: Processed EOS callback 0x${pending.callback.toString(16)} (${ctx.pendingEOSCallbacks.length} remaining)`);
        return true;
    } catch (e) {
        Logger.warn(LogCategory.SYSTEM, `MSS32: EOS callback invoke failed: ${e}`);
        return false;
    }
}
