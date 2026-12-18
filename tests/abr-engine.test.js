import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const sdk = readFileSync(new URL('../sdk/pplayer-sdk.js', import.meta.url), 'utf8');
const tracks = [360, 720, 1080, 1440].map((height, i) => ({
    id: 3 - i, type: 'video', bitrate: 400000 * 2 ** i, height, width: height * 2,
})).concat({ id: 9, type: 'audio' });

function fixture(active = 2, { skipWarmup = true } = {}) {
    let time = 0;
    const modules = {};
    const start = sdk.indexOf('__modules["/abr-engine.mjs"]');
    runInNewContext(sdk.slice(start, sdk.indexOf('__modules["/sei-timestamp.mjs"]', start)), {
        __modules: modules, performance: { now: () => time }, console: { log() {} }, playbackDebugLog() {},
        fetch() { assert.fail('ABR must not download for speed testing'); },
    });
    const exports = {};
    modules['/abr-engine.mjs']({}, exports);
    const abr = new exports.ABREngine();
    abr.setTracks(tracks, active);
    if (skipWarmup) time += 60_000;
    return {
        abr,
        tick(extra = {}) {
            time += 1000;
            return abr.update({ protocol: 'tcp', candidatePairId: 'a', hasVideoSample: true,
                isVideoActive: true, fps: 30, statsFps: 30, sourceFps: 30, arrivalFps: 30, jitterOutputFps: 30,
                jitterDelayMs: 100, lossPct: 0, rttMs: 50, sampleSeconds: 1, audioKbps: 64, ...extra });
        },
        hold(seconds, extra) {
            for (let i = 0; i < seconds; i++) assert.equal(this.tick(extra), null);
        },
        advance(ms) { time += ms; },
        now() { return time; },
    };
}

const low = { fps: 21, statsFps: 21 };
const stall = { fps: 0, jitterOutputFps: 0, frozen: true };

test('60-second warmup and three corroborated low-FPS samples drop one rung', () => {
    const f = fixture(0, { skipWarmup: false });
    f.hold(59, { ...low, jitterOutputFps: 21 });
    assert.equal(f.tick({ ...low, jitterOutputFps: 21 }), null);
    assert.equal(f.tick({ ...low, jitterOutputFps: 21 }), null);
    assert.equal(f.tick({ ...low, jitterOutputFps: 21 }).targetTrackId, 1);
});

test('low FPS alone and TCP packet loss do not downgrade', () => {
    fixture(0).hold(20, { ...low, lossPct: 9 });
});

test('UDP loss corroborates low FPS', () => {
    const f = fixture(0);
    const bad = { ...low, protocol: 'udp', lossPct: 2 };
    f.hold(2, bad);
    assert.equal(f.tick(bad).targetTrackId, 1);
});

test('TCP buffer growth corroborates low FPS', () => {
    const f = fixture(0);
    f.hold(4, low);
    for (const ms of [200, 300, 400]) assert.equal(f.tick({ ...low, jitterDelayMs: ms }), null);
    assert.equal(f.tick({ ...low, jitterDelayMs: 500 }).targetTrackId, 1);
});

test('heavy freeze skips to the lowest video layer, then audio', () => {
    for (const [from, to] of [[0, 3], [3, 9]]) {
        const f = fixture(from);
        f.hold(5);
        assert.equal(f.tick({ ...stall, freezeSeconds: 6 }).targetTrackId, to);
    }
    const f = fixture(3);
    f.hold(5, stall);
    assert.equal(f.tick(stall).targetTrackId, 9);
});

test('25 healthy seconds start a trial and 15 seconds confirm it, independent of capacity', () => {
    const f = fixture();
    f.hold(25, { incomingKbps: 1 });
    assert.equal(f.tick({ incomingKbps: 1 }).targetTrackId, 1);
    f.abr.notifyLayerSwitched(1);
    f.hold(14);
    assert.ok(f.abr.upgradeTrial);
    assert.equal(f.tick(), null);
    assert.equal(f.abr.lastDecision, 'upgrade_confirmed');
});

test('an upgrade trial across transport renegotiation confirms instead of rolling back', () => {
    const f = fixture(3);
    f.hold(25);
    assert.equal(f.tick().targetTrackId, 2);
    const trial = f.abr.upgradeTrial;
    assert.ok(trial);

    // The same ABR session adopts the target from the replacement WHEP session.
    f.abr.setTracks(tracks, 2);
    f.abr.upgradeTrial = { ...trial, confirmedAt: f.now() };
    f.hold(14);
    assert.ok(f.abr.upgradeTrial);
    assert.equal(f.tick(), null);
    assert.equal(f.abr.lastDecision, 'upgrade_confirmed');
});

test('1080p to 1440p requires 120 healthy seconds and 120s average FPS >= 28', () => {
    const f = fixture(1);
    f.hold(120);
    assert.ok(!f.abr.upgradeTrial);
    assert.equal(f.abr.lastReason, 'observing_ultra_hd_stability');
    assert.equal(f.tick().targetTrackId, 0);
});

test('1080p to 1440p stays blocked when the 120s average FPS is below 28', () => {
    const f = fixture(1);
    const slow = { fps: 27, statsFps: 27 };
    f.hold(120, slow);
    assert.equal(f.tick(slow), null);
    assert.equal(f.abr.lastReason, 'ultra_hd_fps_below_target');

    // Recover to 30 FPS; the rolling 120s average must reach 28 first.
    f.hold(39);
    assert.equal(f.abr.lastReason, 'ultra_hd_fps_below_target');
    assert.equal(f.tick().targetTrackId, 0);
});

test('a missed switch ACK or a missing first frame rolls back', () => {
    for (const acknowledged of [false, true]) {
        const f = fixture();
        f.hold(25);
        assert.equal(f.tick().targetTrackId, 1);
        if (acknowledged) f.abr.notifyLayerSwitched(1);
        const samples = { layerSwitchRendering: true, hasVideoSample: false };
        f.hold(acknowledged ? 14 : 7, samples);
        const result = f.tick(samples);
        assert.equal(result.reason, 'upgrade_rollback');
        assert.equal(result.targetTrackId, 2);
    }
});

test('repeated failures back off for 90 seconds, 3 minutes, then 10 minutes', () => {
    const f = fixture();
    for (const delay of [90000, 180000, 600000, 600000]) {
        f.abr.upgradeTrial = { from: 2, target: 1, confirmedAt: null };
        assert.equal(f.abr.rollbackUpgrade().targetTrackId, 2);
        assert.equal(f.abr.upgradeBackoffUntil - f.now(), delay);
    }
});

test('persistent trial stalls roll back before the verification deadline', () => {
    const f = fixture();
    f.hold(25);
    assert.equal(f.tick().targetTrackId, 1);
    f.abr.notifyLayerSwitched(1);
    f.hold(5, stall);
    assert.equal(f.tick(stall).reason, 'upgrade_rollback');
    f.abr.beginSession();
    f.abr.setTracks(tracks, 2);
    f.advance(60_000);
    f.hold(5);
    assert.equal(f.abr.lastReason, 'upgrade_backoff');
});

test('a source that plays its native 15 FPS does not downgrade', () => {
    fixture(0).hold(40, { fps: 15, statsFps: 15, sourceFps: 15, arrivalFps: 15, jitterOutputFps: 15 });
});

test('a health interruption restarts the full 25-second upgrade window', () => {
    const f = fixture();
    f.hold(25);
    assert.equal(f.tick({ fps: 22, statsFps: 22 }), null);
    f.hold(25);
    assert.equal(f.tick().targetTrackId, 1);
});

test('paused and hidden samples cannot switch quality, and a new ICE pair resets sampling', () => {
    const f = fixture();
    f.hold(20);
    f.hold(20, { ...stall, paused: true });
    f.abr.setPageHidden(true);
    f.hold(20, stall);
    f.abr.setPageHidden(false);
    f.hold(6, { ...stall, candidatePairId: 'b' });
    assert.equal(f.tick({ ...stall, candidatePairId: 'b' }).targetTrackId, 3);
    f.abr.setAutoMode(false);
    f.hold(25, stall);
});

test('battery ceiling still prevents a higher-layer trial', () => {
    const f = fixture();
    f.abr.setMaxHeight(720);
    f.hold(35);
    assert.equal(f.abr.lastReason, 'battery_cap');
});

test('auto audio can recover to video but manually paused audio-only cannot', () => {
    const audio = { isVideoActive: false, hasVideoSample: false, protocol: 'udp' };
    const f = fixture(3);
    f.hold(5);
    assert.equal(f.tick({ ...stall, freezeSeconds: 6 }).targetTrackId, 9);
    f.abr.notifyLayerSwitched(9);
    f.hold(28, audio);
    assert.equal(f.tick(audio).targetTrackId, 3);
    fixture(9).hold(40, audio);
});
