import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const sdk = readFileSync(new URL('../sdk/pplayer-sdk.js', import.meta.url), 'utf8');
const start = sdk.indexOf('const AUTO_RESUME_RETRY_DELAYS_MS');
const end = sdk.indexOf("document.getElementById('startPlay')", start);
assert.ok(start >= 0 && end > start);
const code = sdk.slice(start, end);
const pauseStart = sdk.indexOf("video.addEventListener('pause', () => {");
const pauseEnd = sdk.indexOf('// Keep the shared media element', pauseStart);
const pauseCode = sdk.slice(pauseStart, pauseEnd);
assert.ok(pauseStart >= 0 && pauseEnd > pauseStart);

function fixture({ withCanvasFallback = false } = {}) {
    let now = 10_000;
    let nextId = 0;
    let playCalls = 0;
    let rejectPlay = null;
    let startStreamCalls = 0;
    let peerState = 'connected';
    let overlay = null;
    let canvasForces = 0;
    let canvasReleases = 0;
    let canvasAvailable = true;
    const timers = new Map();
    const listeners = new Map();

    function add(target, type, callback) {
        if (!listeners.has(target)) listeners.set(target, new Map());
        const map = listeners.get(target);
        if (!map.has(type)) map.set(type, []);
        map.get(type).push(callback);
    }
    function emit(target, type, event = {}) {
        for (const callback of listeners.get(target)?.get(type) || []) callback(event);
    }
    const target = { addEventListener(type, callback) { add(target, type, callback); } };
    const video = {
        srcObject: { id: 'media' },
        paused: true,
        pause() { this.paused = true; emit(video, 'pause'); },
        play() {
            playCalls++;
            if (rejectPlay) {
                return Promise.reject(Object.assign(new Error('blocked'), { name: rejectPlay }));
            }
            this.paused = false;
            emit(video, 'play');
            return Promise.resolve();
        },
        addEventListener(type, callback) { add(video, type, callback); },
        parentElement: {
            appendChild(element) { overlay = element; },
        },
    };
    const document = {
        hidden: false,
        createElement(tag) {
            const element = {
                tagName: tag.toUpperCase(),
                style: {},
                hidden: false,
                textContent: '',
                className: '',
                onclick: null,
                addEventListener(type, callback) {
                    if (type === 'click') element.onclick = callback;
                },
                click() {
                    element.onclick?.({
                        preventDefault() {},
                        stopPropagation() {},
                    });
                },
            };
            return element;
        },
        addEventListener(type, callback) { add(document, type, callback); },
    };
    const window = { addEventListener(type, callback) { add(window, type, callback); } };
    if (withCanvasFallback) {
        window.WebRtcPresentation = {
            forceCanvas() { canvasForces++; return canvasAvailable; },
            releaseCanvas() { canvasReleases++; return false; },
        };
    }
    const sandbox = {
        Date: class extends Date { static now() { return now; } },
        Promise,
        setTimeout(callback, delay) {
            const id = ++nextId;
            timers.set(id, { callback, delay });
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
        console: { log() {}, warn() {} },
        video,         document, window,
        abrEngine: { currentTrackId: 2, audioTrackId: 9 },
        videoPaused: false,
        heavyLagAudio: null,
        streamParked: false,
        reader: {},
        playbackRace: null,
        activePlaybackPath: null,
        currentMediaStream: { id: 'media' },
        playbackDebugLog() {},
        lagTracker: { cancelStall() {} },
        clearHeavyLagTimer() {},
        videoFreezeSince: null,
        lastStartManual: false,
        showToast() {},
        playbackPeer() { return { connectionState: peerState }; },
        startStream() { startStreamCalls++; },
    };
    const helpers = runInNewContext(
        pauseCode + '\n' + code +
        `\n({
            pauseVideoIntentionally,
            cancelAutoResume,
            ensurePlaybackNotPaused,
            scheduleLifecycleRecovery,
            __setLastDecodedVideoAt(value) { lastDecodedVideoAt = value; },
        });`, sandbox);
    return {
        video, document, window, sandbox, ...helpers,
        get playCalls() { return playCalls; },
        get startStreamCalls() { return startStreamCalls; },
        get overlay() { return overlay; },
        get canvasForces() { return canvasForces; },
        get canvasReleases() { return canvasReleases; },
        get timers() { return timers; },
        rejectNext(name) { rejectPlay = name; },
        allowPlay() { rejectPlay = null; },
        setCanvasAvailable(value) { canvasAvailable = value; },
        setPeerState(state) { peerState = state; },
        advance(ms) { now += ms; },
        emitDocument(type, event) { emit(document, type, event); },
        emitVideo(type, event) { emit(video, type, event); },
        runTimer(delay) {
            const entry = [...timers].find(([, timer]) => timer.delay === delay);
            assert.ok(entry, `missing timer ${delay}`);
            timers.delete(entry[0]);
            entry[1].callback();
        },
    };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('unexpected video pause auto-resumes on the same element', async () => {
    const f = fixture();
    f.video.paused = true;
    f.emitVideo('pause');
    await settle();
    assert.equal(f.playCalls, 1);
    assert.equal(f.video.paused, false);
    assert.equal(f.video.srcObject.id, 'media');
    assert.equal(f.timers.size, 0);
});

test('intentional, audio-only, and parked pauses are not resumed', () => {
    const f = fixture();
    f.sandbox.videoPaused = true;
    f.video.paused = true;
    f.emitVideo('pause');
    assert.equal(f.playCalls, 0);

    f.sandbox.videoPaused = false;
    f.sandbox.abrEngine.currentTrackId = 9;
    f.emitVideo('pause');
    assert.equal(f.playCalls, 0);
    f.sandbox.abrEngine.currentTrackId = 2;

    f.sandbox.streamParked = true;
    f.emitVideo('pause');
    assert.equal(f.playCalls, 0);
    f.sandbox.streamParked = false;

    f.video.paused = false;
    f.pauseVideoIntentionally();
    assert.equal(f.playCalls, 0);
    assert.equal(f.video.paused, true);
});

test('paused while hidden resumes when the page becomes visible', async () => {
    const f = fixture();
    f.document.hidden = true;
    f.video.paused = true;
    f.emitVideo('pause');
    assert.equal(f.playCalls, 0);
    f.document.hidden = false;
    f.emitDocument('visibilitychange');
    await settle();
    assert.equal(f.playCalls, 1);
    assert.equal(f.video.paused, false);
});

test('blocked play retries then falls back to the next page gesture', async () => {
    const f = fixture();
    f.rejectNext('NotAllowedError');
    f.video.paused = true;
    f.emitVideo('pause');
    await settle();
    assert.equal(f.playCalls, 1);
    assert.equal(f.video.paused, true);
    assert.equal([...f.timers.values()][0].delay, 300);

    f.runTimer(300);
    await settle();
    assert.equal(f.playCalls, 2);
    assert.equal([...f.timers.values()][0].delay, 1000);

    f.allowPlay();
    // A tap on a control is ignored; a tap elsewhere retries during the gesture.
    f.emitDocument('touchend', { target: { closest: () => ({ tagName: 'BUTTON' }) } });
    assert.equal(f.playCalls, 2);
    f.emitDocument('touchend', { target: { closest: () => null } });
    await settle();
    assert.equal(f.playCalls, 3);
    assert.equal(f.video.paused, false);
    assert.equal(f.timers.size, 0);
});

test('a paused session with no pause event is resumed by the stats watchdog', async () => {
    const f = fixture();
    f.video.paused = true;
    f.ensurePlaybackNotPaused();
    await settle();
    assert.equal(f.playCalls, 1);
    assert.equal(f.video.paused, false);

    f.video.paused = true;
    f.sandbox.videoPaused = true;
    f.ensurePlaybackNotPaused();
    assert.equal(f.playCalls, 1);
});

test('a pause triggered by a tap on native video controls stays paused', async () => {
    const f = fixture();
    f.video.paused = false;
    f.emitVideo('pointerdown');
    f.video.paused = true;
    f.emitVideo('pause');
    assert.equal(f.playCalls, 0);
    f.emitVideo('play');
    f.advance(1_000);
    f.emitVideo('pause');
    await settle();
    assert.equal(f.playCalls, 1);
});

test('blocked play renders on canvas instead of retrying when available', async () => {
    const f = fixture({ withCanvasFallback: true });
    f.rejectNext('NotAllowedError');
    f.video.paused = true;
    f.emitVideo('pause');
    await settle();
    assert.equal(f.playCalls, 1);
    assert.equal(f.canvasForces, 1);
    assert.equal(f.timers.size, 0);
    assert.equal(f.overlay, null);

    f.allowPlay();
    f.emitDocument('touchend', { target: { closest: () => null } });
    await settle();
    assert.equal(f.playCalls, 2);
    assert.equal(f.video.paused, false);
    assert.equal(f.canvasReleases, 1);
    assert.equal(f.overlay, null);
});

test('blocked play falls back to the tap overlay when canvas cannot render', async () => {
    const f = fixture({ withCanvasFallback: true });
    f.setCanvasAvailable(false);
    f.rejectNext('NotAllowedError');
    f.video.paused = true;
    f.emitVideo('pause');
    await settle();
    assert.equal(f.playCalls, 1);
    assert.equal(f.canvasForces, 1);
    assert.ok(f.overlay);
    assert.equal(f.overlay.hidden, false);
    assert.equal([...f.timers.values()][0].delay, 300);
});

test('a NotAllowedError shows a tap-to-play overlay whose click resumes playback', async () => {
    const f = fixture();
    f.rejectNext('NotAllowedError');
    f.video.paused = true;
    f.emitVideo('pause');
    await settle();
    assert.ok(f.overlay);
    assert.equal(f.overlay.hidden, false);
    assert.equal(f.overlay.textContent, 'Tap to play');
    f.allowPlay();
    f.overlay.click();
    await settle();
    assert.equal(f.video.paused, false);
    assert.equal(f.overlay.hidden, true);
});

test('a tap on a video without native controls does not suppress auto-resume', async () => {
    const f = fixture();
    f.video.controls = false;
    f.video.paused = false;
    f.emitVideo('pointerdown');
    f.video.paused = true;
    f.emitVideo('pause');
    await settle();
    assert.equal(f.playCalls, 1);
    assert.equal(f.video.paused, false);
});

test('visible resume with fresh decoded frames does not restart the session', () => {
    const f = fixture();
    f.emitDocument('visibilitychange');
    f.__setLastDecodedVideoAt(11_000);
    f.advance(2_500);
    f.runTimer(2_500);
    assert.equal(f.startStreamCalls, 0);
});

test('visible resume restarts when the peer is disconnected or frames never decode', () => {
    const frozen = fixture();
    frozen.emitDocument('visibilitychange');
    frozen.advance(2_500);
    frozen.runTimer(2_500);
    assert.equal(frozen.startStreamCalls, 1);

    const disconnected = fixture();
    disconnected.setPeerState('disconnected');
    disconnected.emitDocument('visibilitychange');
    disconnected.__setLastDecodedVideoAt(11_000);
    disconnected.advance(2_500);
    disconnected.runTimer(2_500);
    assert.equal(disconnected.startStreamCalls, 1);
});

test('visible resume does not restart while play() is still awaiting a gesture', async () => {
    const f = fixture();
    f.rejectNext('NotAllowedError');
    f.video.paused = true;
    f.emitDocument('visibilitychange');
    await settle();
    f.advance(2_500);
    f.runTimer(2_500);
    assert.equal(f.startStreamCalls, 0);
});
