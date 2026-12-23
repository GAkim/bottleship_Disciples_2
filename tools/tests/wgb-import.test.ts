import { afterEach, beforeEach, expect, test } from "bun:test";
import { buildZip } from "@bottleship/formats/wgb/zip-build";
import { finalizeBundle } from "../../src/worker/runtime/filesystem/wgb-build";
import { WgbCache } from "../../src/worker/runtime/filesystem/wgb-cache";
import { bundleCacheClearPlan } from "../../src/worker/runtime/filesystem/wgb-cache-policy";
import { WgbLoader } from "../../src/worker/runtime/filesystem/wgb-loader";
import { FakeDirHandle, installFakeOpfs } from "./fixtures/fake-opfs";

const originalFetch = globalThis.fetch;
const originalNavigator = globalThis.navigator;
const internal = WgbCache as unknown as { cacheDir: FileSystemDirectoryHandle | null };
const previousDir = internal.cacheDir;
const runtime = globalThis as { __wgbBlockCache?: { close(): void } };
const previousBlockCache = runtime.__wgbBlockCache;
const requests: string[] = [];
let root: FakeDirHandle;

beforeEach(() => {
    root = installFakeOpfs();
    internal.cacheDir = null;
    requests.length = 0;
    // Vite serves the SPA for an unknown path, including a successful HEAD.
    globalThis.fetch = (async (input, init) => {
        requests.push(`${init?.method ?? "GET"} ${input}`);
        return new Response(init?.method === "HEAD" ? null : "<!doctype html>".padEnd(1646), {
            headers: { "Content-Type": "text/html", "Content-Length": "1646", ETag: '"index"' },
        });
    }) as typeof fetch;
});

afterEach(() => {
    WgbCache.releaseMountedSource();
    if (runtime.__wgbBlockCache !== previousBlockCache) runtime.__wgbBlockCache?.close();
    runtime.__wgbBlockCache = previousBlockCache;
    internal.cacheDir = previousDir;
    globalThis.fetch = originalFetch;
    Object.assign(globalThis, { navigator: originalNavigator });
});

test("a wizard import stays in browser storage across launches without a server check", async () => {
    const bs = await root.getDirectoryHandle("bottleship", { create: true });
    const cache = await bs.getDirectoryHandle("wgb-cache", { create: true });
    // Older builds stored a download marker alongside the HTML from a failed launch.
    await cache.getFileHandle("gog-123.wgb.version.json", { create: true });
    const wizard = await bs.getDirectoryHandle("_wizard", { create: true });
    const staged = await wizard.getFileHandle("test.wgb", { create: true });
    const manifest = { formatVersion: 2, gameId: "gog:123", entrypoint: "rom/game.exe", rom: "rom" };
    const exe = new TextEncoder().encode("MZ-test");
    staged.file.data = buildZip(new Map([
        ["manifest.json", new TextEncoder().encode(JSON.stringify(manifest))],
        [manifest.entrypoint, exe],
    ]));
    const result = await finalizeBundle({ stagedPath: "_wizard/test.wgb", manifest, destination: "play" });
    expect(result.cacheKey).toBe("gog-123.wgb");
    expect(bundleCacheClearPlan(cache.children.keys())).toEqual([]);
    const url = `/apps/byo/${result.cacheKey}`;
    for (const preload of [true, false]) {
        const bundle = await WgbLoader.fromUrl(url, { preload });
        expect(bundle.manifest.gameId).toBe(manifest.gameId);
        expect(bundle.entrypointBytes).toEqual(exe);
        WgbCache.releaseMountedSource();
    }
    expect(requests).toEqual([]);
});

test("an import can be read in slices when a sync handle is unavailable", async () => {
    const bs = await root.getDirectoryHandle("bottleship", { create: true });
    const cache = await bs.getDirectoryHandle("wgb-cache", { create: true });
    const file = await cache.getFileHandle("local.wgb", { create: true });
    const exe = new TextEncoder().encode("MZ-local");
    file.file.data = buildZip(new Map([
        ["manifest.json", new TextEncoder().encode('{"entrypoint":"game.exe"}')],
        ["game.exe", exe],
    ]));
    file.createSyncAccessHandle = async () => { throw new Error("locked"); };
    const snapshot = await file.getFile();
    snapshot.arrayBuffer = async () => { throw new Error("Unexpected whole-file read"); };
    file.getFile = async () => snapshot;
    const bundle = await WgbLoader.fromUrl("/apps/byo/local.wgb");
    expect(bundle.entrypointBytes).toEqual(exe);
    expect(requests).toEqual([]);
});

test("a missing import prompts re-import without downloading the app page", async () => {
    await expect(WgbLoader.fromUrl("/apps/byo/missing.wgb", { preload: true })).rejects.toThrow(/import.*again/i);
    expect(requests).toEqual([]);
});
