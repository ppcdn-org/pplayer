import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const sdk = readFileSync(new URL('../sdk/pplayer-sdk.js', import.meta.url), 'utf8');

function failureFixture() {
    const timers = new Map();
    const reports = [];
    let nextTimer = 1;
    const context = {
        URL,
        playOutcomeReported: false,
        playOutcomeCondition: null,
        playStartedAt: 0,
        firstFrameAt: null,
        firstFrameDecoded: false,
        playReportIpv4: '',
        activePlayConfig: { appId: 'app', streamName: 'main', ppcenter: 'https://center.example' },
        activePlaybackPathName: 'edge',
        autoResumeBlocked: false,
        pc: { connectionState: 'connected' },
        video: { videoHeight: 1080 },
        playbackPeer: () => context.pc,
        fetch: (_url, options) => { reports.push(JSON.parse(options.body)); return Promise.resolve(); },
        startPlaySession() {},
        setTimeout(callback, delay) {
            const id = nextTimer++;
            timers.set(id, { callback, delay });
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
    };
    const api = runInNewContext(`
        ${sdk.slice(sdk.indexOf('const PLAY_START_TIMEOUT_MS'), sdk.indexOf('function reportFirstPresentedFrame('))}
        ({ notePlaybackConnectionHealthy, clearPlayStartTimeout });
    `, context);
    return {
        ...api,
        context,
        reports,
        timers,
        fire() {
            const [id, timer] = timers.entries().next().value;
            timers.delete(id);
            timer.callback();
        },
    };
}

test('a healthy connection with no video data reports one playback timeout', () => {
    const f = failureFixture();
    f.notePlaybackConnectionHealthy();
    assert.equal(f.timers.size, 1);
    assert.equal([...f.timers.values()][0].delay, 8000);
    f.fire();
    assert.equal(f.reports.length, 1);
    assert.equal(f.reports[0].isOK, false);
    assert.equal(f.reports[0].reason, 'timeout: no video data');
});

test('no timeout failure is reported without a healthy connection or after playback or autoplay block', () => {
    const disconnected = failureFixture();
    disconnected.context.pc.connectionState = 'connecting';
    disconnected.notePlaybackConnectionHealthy();
    disconnected.fire();
    assert.equal(disconnected.reports.length, 0);

    const blocked = failureFixture();
    blocked.context.autoResumeBlocked = true;
    blocked.notePlaybackConnectionHealthy();
    blocked.fire();
    assert.equal(blocked.reports.length, 0);

    const playing = failureFixture();
    playing.context.firstFrameAt = 1;
    playing.notePlaybackConnectionHealthy();
    assert.equal(playing.timers.size, 0);

    const stopped = failureFixture();
    stopped.notePlaybackConnectionHealthy();
    stopped.clearPlayStartTimeout();
    assert.equal(stopped.timers.size, 0);
});
