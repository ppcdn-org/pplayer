import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

// Load the bundle's ABR module without starting the DOM and WebRTC SDK.
const sdk = readFileSync(new URL('../sdk/pplayer-sdk.js', import.meta.url), 'utf8');
const moduleStart = sdk.indexOf('__modules["/abr-engine.mjs"]');
const moduleEnd = sdk.indexOf('__modules["/sei-timestamp.mjs"]', moduleStart);
assert.ok(moduleStart >= 0 && moduleEnd > moduleStart);
const abrModule = sdk.slice(moduleStart, moduleEnd);
const tracks = [
    { id: 2, type: 'video', bitrate: 400_000, width: 712, height: 400 },
    { id: 1, type: 'video', bitrate: 800_000, width: 960, height: 540 },
    { id: 0, type: 'video', bitrate: 1_600_000, width: 1600, height: 900 },
    { id: 9, type: 'audio', bitrate: 64_000 },
];
const healthy = {
    hasVideoSample: true,
    isVideoActive: true,
    videoKbps: 500,
    audioKbps: 64,
    audioLossPct: 0,
    incomingKbps: 0,
    sourceFps: 30,
    fps: 30,
    rttMs: 50,
    candidatePairId: 'candidate-a',
    lossPct: 0,
};
const audioOnly = {
    hasVideoSample: false,
    isVideoActive: false,
    audioKbps: 64,
    audioLossPct: 0,
    incomingKbps: 0,
    rttMs: 50,
};

function fixture(activeId = 1, trackList = tracks) {
    let time = 0;
    let fetchCalls = 0;
    const modules = {};
    runInNewContext(abrModule, {
        __modules: modules,
        performance: { now: () => time },
        console: { log() {} },
        fetch() {
            fetchCalls++;
            throw new Error('ABR must use the existing media session');
        },
    });
    const exports = {};
    modules['/abr-engine.mjs']({}, exports);
    const engine = new exports.ABREngine();
    engine.setTracks(trackList, activeId);
    return {
        engine,
        advance(ms) { time += ms; },
        tick(signals = {}) {
            time += 1_000;
            return engine.update({ ...healthy, ...signals });
        },
        hold(seconds, signals = {}) {
            for (let i = 0; i < seconds; i++) assert.equal(this.tick(signals), null);
        },
        assertNoFetch() { assert.equal(fetchCalls, 0); },
    };
}

test('sustained RTP congestion downgrades during warmup', () => {
    const abr = fixture();
    abr.advance(5_000);
    abr.tick();
    const congestion = { lossPct: 2, rttMs: 250 };
    abr.hold(2, congestion);
    const decision = abr.tick(congestion);
    assert.equal(decision.reason, 'congestion');
    assert.equal(decision.targetTrackId, 2);
    assert.equal(abr.engine.currentTrackId, 1);
    abr.engine.setTracks(tracks, 2);
    assert.equal(abr.engine.pendingTrackId, null);
    assert.equal(abr.engine.currentTrackId, 2);
    assert.ok(abr.engine.upgradeBackoffUntil > 0);
});

test('a congestion downgrade drops two rungs (1440 -> 720, 1080 -> 360)', () => {
    const fourTracks = [
        { id: 3, type: 'video', bitrate: 400_000, width: 640, height: 360 },
        { id: 2, type: 'video', bitrate: 800_000, width: 1280, height: 720 },
        { id: 1, type: 'video', bitrate: 1_600_000, width: 1920, height: 1080 },
        { id: 0, type: 'video', bitrate: 3_200_000, width: 2560, height: 1440 },
    ];
    const congestion = { lossPct: 2, rttMs: 250 };
    for (const [active, expected] of [[0, 2], [1, 3]]) {
        const abr = fixture(active, fourTracks);
        abr.advance(5_000);
        abr.tick();
        abr.hold(2, congestion);
        const decision = abr.tick(congestion);
        assert.equal(decision.reason, 'congestion');
        assert.equal(decision.targetTrackId, expected);
    }
});

test('a device max height caps high layers and blocks upgrades above it', () => {
    const fourTracks = [
        { id: 3, type: 'video', bitrate: 400_000, width: 640, height: 360 },
        { id: 2, type: 'video', bitrate: 800_000, width: 1280, height: 720 },
        { id: 1, type: 'video', bitrate: 1_600_000, width: 1920, height: 1080 },
        { id: 0, type: 'video', bitrate: 3_200_000, width: 2560, height: 1440 },
    ];
    const abr = fixture(1, fourTracks);
    abr.engine.setMaxHeight(720);
    abr.advance(5_000);
    const cap = abr.tick();
    assert.equal(cap.reason, 'battery_cap');
    assert.equal(cap.targetTrackId, 2);
    abr.engine.notifyLayerSwitched(2);
    abr.hold(29);
    assert.equal(abr.tick(), null);
    abr.engine.setMaxHeight(0);
    assert.equal(abr.tick().targetTrackId, 1);
});

test('brief loss and a stable low-FPS source keep the current layer', () => {
    const abr = fixture();
    abr.advance(15_000);
    abr.hold(1, { lossPct: 6 });
    abr.hold(5, { sourceFps: 15, fps: 15 });
    assert.equal(abr.engine.currentTrackId, 1);
    assert.equal(abr.engine.pendingTrackId, null);
});

test('sustained decode shortfall can downgrade even when no frame decodes', () => {
    const abr = fixture();
    abr.advance(5_000);
    abr.hold(4, { fps: null });
    abr.hold(2, { fps: 0 });
    assert.equal(abr.tick({ fps: 0 }).reason, 'fps_low');
});

test('a browser capacity estimate speeds up a trial when it covers video and audio headroom', () => {
    const abr = fixture(2);
    abr.hold(15, { incomingKbps: 1_000 }); // 1.2 × (800 + 64) = 1036.8 kbps.
    const decision = abr.tick({ incomingKbps: 1_300 });
    assert.equal(decision.reason, 'receiver_capacity');
    assert.equal(decision.targetTrackId, 1);
    assert.equal(abr.engine.currentTrackId, 2);
    abr.assertNoFetch();
});

test('stable playback without a capacity estimate tries a single rung using only media', () => {
    const abr = fixture(2);
    abr.hold(29);
    const decision = abr.tick();
    assert.equal(decision.reason, 'stable_playback');
    assert.equal(decision.targetTrackId, 1);

    abr.engine.setTracks(tracks, 1);
    abr.hold(9, { incomingKbps: 4_000 });
    assert.ok(abr.engine.upgradeTrial);
    abr.hold(1, { incomingKbps: 4_000 });
    assert.equal(abr.engine.upgradeTrial, null);
    assert.equal(abr.engine.lastDecision, 'upgrade_confirmed');
    assert.equal(abr.engine.currentTrackId, 1);
    abr.assertNoFetch();
});

test('a failed upgrade rolls back and starts a hold before another trial', () => {
    const abr = fixture(2);
    abr.hold(14, { incomingKbps: 1_300 });
    assert.equal(abr.tick({ incomingKbps: 1_300 }).targetTrackId, 1);
    abr.engine.notifyLayerSwitched(1);

    const stalled = { fps: 0, sourceFps: 0 };
    abr.hold(6, stalled); // Settle for four ticks, then see two stalled samples.
    const rollback = abr.tick(stalled);
    assert.equal(rollback.targetTrackId, 2);
    assert.equal(rollback.reason, 'upgrade_rollback');
    abr.engine.notifyLayerSwitched(2);
    abr.hold(89, { incomingKbps: 4_000 });
    assert.equal(abr.tick({ incomingKbps: 4_000 }).targetTrackId, 1);
    abr.assertNoFetch();
});

test('a confirmed trial with missing stats rolls back by the observation deadline', () => {
    const abr = fixture(2);
    abr.hold(29);
    assert.equal(abr.tick().targetTrackId, 1);
    abr.engine.notifyLayerSwitched(1);
    abr.hold(14, { hasVideoSample: false });
    assert.equal(abr.tick({ hasVideoSample: false }).targetTrackId, 2);
});

test('a capped or unconfirmed upgrade waits before retrying', () => {
    for (const capped of [true, false]) {
        const abr = fixture(2);
        abr.hold(29);
        assert.equal(abr.tick().targetTrackId, 1);
        if (capped) abr.engine.notifyLayerSwitched(2);
        abr.hold(30, { incomingKbps: 4_000 });
        assert.equal(abr.engine.currentTrackId, 2);
        assert.equal(abr.engine.upgradeTrial, null);
        assert.ok(abr.engine.upgradeBackoffUntil > 0);
    }
});

test('settling and missing samples do not accumulate low FPS', () => {
    const abr = fixture();
    abr.hold(6, { fps: 10 });
    abr.hold(1, { fps: 10, hasVideoSample: false });
    abr.hold(2, { fps: 10 });
    assert.equal(abr.tick({ fps: 10 }).reason, 'fps_low');
});

test('reconnect discards old trial state and starts a fresh warmup', () => {
    const abr = fixture(2);
    abr.hold(29);
    assert.equal(abr.tick().targetTrackId, 1);
    abr.engine.notifyLayerSwitched(1);
    abr.engine.beginSession();
    assert.equal(abr.engine.currentTrackId, null);
    assert.equal(abr.engine.upgradeTrial, null);
    abr.engine.setTracks(tracks, 2);
    abr.hold(14, { incomingKbps: 4_000 });
});

test('manual mode suppresses automatic switches and clears an active trial', () => {
    const abr = fixture(2);
    abr.hold(29);
    assert.equal(abr.tick().targetTrackId, 1);
    abr.engine.notifyLayerSwitched(1);
    abr.engine.setAutoMode(false);
    abr.hold(20, { fps: 5, lossPct: 10 });
    assert.equal(abr.engine.upgradeTrial, null);
});

test('an RTT spike with fewer arriving frames can downgrade a lossless transport', () => {
    const abr = fixture();
    abr.advance(5_000);
    abr.tick();
    const queued = { rttMs: 250, fps: 12, sourceFps: 12 };
    abr.hold(2, queued);
    assert.equal(abr.tick(queued).reason, 'congestion');
});

test('a higher RTT on a replacement ICE pair gets a fresh baseline', () => {
    const abr = fixture();
    abr.advance(5_000);
    abr.tick();
    abr.hold(4, { candidatePairId: 'candidate-b', rttMs: 250, lossPct: 2 });
});

function parkOnAudio() {
    const abr = fixture(2);
    abr.advance(5_000);
    abr.tick();
    abr.hold(2, { lossPct: 6 });
    const decision = abr.tick({ lossPct: 6 });
    assert.equal(decision.reason, 'audio_only');
    assert.equal(decision.targetTrackId, 9);
    abr.engine.notifyLayerSwitched(9);
    return abr;
}

test('a hard decode stall counts as bad media and reaches audio-only', () => {
    const abr = fixture(1);
    abr.advance(5_000);
    abr.tick();
    const stalled = { fps: 0, sourceFps: 0 };
    abr.hold(2, stalled);
    const stepDown = abr.tick(stalled);
    assert.equal(stepDown.reason, 'decode_stall');
    assert.equal(stepDown.targetTrackId, 2);
    abr.engine.notifyLayerSwitched(2);
    abr.hold(4, stalled);
    abr.hold(2, stalled);
    const audioDecision = abr.tick(stalled);
    assert.equal(audioDecision.reason, 'audio_only');
    assert.equal(audioDecision.targetTrackId, 9);
});

test('a rendered layer restarts settle before decode-stall decisions', () => {
    const abr = fixture(1);
    abr.advance(5_000);
    abr.tick();
    const stalled = { fps: 0, sourceFps: 0 };
    abr.hold(2, stalled);
    abr.engine.notifyLayerRendered();
    abr.hold(4, stalled);
    abr.hold(2, stalled);
    assert.equal(abr.tick(stalled).reason, 'decode_stall');
});

test('a layer switch in flight is not treated as a decode stall', () => {
    const abr = fixture(2);
    abr.advance(5_000);
    abr.tick();
    abr.engine.notifyLayerSwitched(1);
    const rendering = { fps: 0, sourceFps: 0, layerSwitchRendering: true };
    abr.hold(5, rendering);
    abr.hold(5, rendering);
    assert.equal(abr.engine.lastDecision, 'switch_rendering');
    assert.equal(abr.engine.badMediaStreak, 0);
    assert.equal(abr.engine.pendingTrackId, null);
});

test('even the lowest video layer parks on audio under sustained severe loss', () => {
    const abr = parkOnAudio();
    assert.equal(abr.engine.currentTrackId, 9);
    assert.equal(abr.engine.audioOnlyAuto, true);
});

test('RTT above 800ms blocks quality upgrades', () => {
    const abr = fixture(2);
    abr.hold(30, { rttMs: 900 });
    assert.equal(abr.engine.currentTrackId, 2);
    assert.equal(abr.engine.pendingTrackId, null);
    assert.equal(abr.engine.lastDecision, 'rtt_hold');
});

test('RTT above 800ms rolls back an active upgrade trial', () => {
    const abr = fixture(2);
    abr.hold(14, { incomingKbps: 1_300 });
    assert.equal(abr.tick({ incomingKbps: 1_300 }).targetTrackId, 1);
    abr.engine.notifyLayerSwitched(1);
    const slow = { rttMs: 900, incomingKbps: 1_300 };
    abr.hold(4, slow);
    const rollback = abr.tick(slow);
    assert.equal(rollback.reason, 'upgrade_rollback');
    assert.equal(rollback.targetTrackId, 2);
    abr.assertNoFetch();
});

test('RTT above 800ms blocks audio-only recovery to video', () => {
    const abr = parkOnAudio();
    abr.hold(4, audioOnly);
    abr.hold(1, audioOnly);
    abr.hold(30, { ...audioOnly, rttMs: 900 });
    assert.equal(abr.engine.pendingTrackId, null);
    assert.equal(abr.engine.audioOnlyAuto, true);
});

test('audio-only recovers to the lowest video layer after sustained healthy audio', () => {
    const abr = parkOnAudio();
    abr.hold(4, audioOnly);
    abr.hold(1, audioOnly); // starts the healthy-audio timer
    abr.hold(14, audioOnly);
    const decision = abr.tick(audioOnly);
    assert.equal(decision.reason, 'audio_recover');
    assert.equal(decision.targetTrackId, 2);
    assert.equal(abr.engine.audioOnlyAuto, false);
    assert.equal(abr.engine.upgradeTrial.from, 9);
});

test('a user-paused video is not auto-resumed by audio-only recovery', () => {
    const abr = parkOnAudio();
    abr.engine.audioOnlyAuto = false;
    abr.hold(4, audioOnly);
    abr.hold(30, audioOnly);
    assert.equal(abr.engine.currentTrackId, 9);
    assert.equal(abr.engine.pendingTrackId, null);
});

test('audio-only recovery waits while the capacity estimate cannot fit the lowest layer', () => {
    const abr = parkOnAudio();
    abr.hold(4, audioOnly);
    abr.hold(1, audioOnly);
    abr.hold(30, { ...audioOnly, incomingKbps: 300 });
    assert.equal(abr.engine.pendingTrackId, null);
    assert.equal(abr.engine.audioOnlyAuto, true);
});

test('a failed audio-only recovery rolls back to audio and backs off', () => {
    const abr = parkOnAudio();
    abr.hold(4, audioOnly);
    abr.hold(1, audioOnly);
    abr.hold(14, audioOnly);
    assert.equal(abr.tick(audioOnly).targetTrackId, 2);
    abr.engine.notifyLayerSwitched(2);
    const stalled = { fps: 0, sourceFps: 0 };
    abr.hold(6, stalled);
    const rollback = abr.tick(stalled);
    assert.equal(rollback.reason, 'upgrade_rollback');
    assert.equal(rollback.targetTrackId, 9);
    abr.engine.notifyLayerSwitched(9);
    assert.equal(abr.engine.currentTrackId, 9);
    assert.equal(abr.engine.audioOnlyAuto, true);
    assert.ok(abr.engine.upgradeBackoffUntil > 0);
    abr.assertNoFetch();
});
