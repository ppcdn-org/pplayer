import PPPlayer from './sdk/pplayer-sdk.js?v=1.0.91';

const $ = (id) => document.getElementById(id);
const ui = {
    stream: $('appStreamInput'),
    status: $('appStatus'),
    ws: $('appWsStatus'),
    quality: $('appQualitySelect'),
    p2p: $('appP2P'),
    start: $('appStartBtn'),
    exit: $('appExitBtn'),
    pauseVideo: $('appPauseVideoBtn'),
    pauseAudio: $('appPauseAudioBtn'),
    mute: $('appMuteBtn'),
    volume: $('appVolumeSlider'),
    snapshot: $('appSnapshotBtn'),
    record: $('appRecordBtn'),
    fullscreen: $('appFullscreenBtn'),
    stats: $('appStatsBtn'),
    debugUpload: $('appDebugUploadBtn'),
};

const params = new URLSearchParams(window.location.search);
const DEFAULT_PPCENTER = 'https://api.pp-cdn.org';
const queryPpcenter = (params.get('ppcenter') || '').trim() || DEFAULT_PPCENTER;
const queryP2P = !(params.get('p2p') === '0' || params.get('p2p') === 'false');
const queryCodec = (() => {
    const value = (params.get('codec') || '').trim().toLowerCase();
    return value === 'h264' || value === 'hevc' ? value : '';
})();

ui.p2p.checked = queryP2P;

let player = null;
let playing = false;
let playStartedAt = 0;
let videoPaused = false;
let audioPaused = false;
let muted = true;
let volume = 100;
let lastAudibleVolume = 100;
let statsVisible = true;
let syncTimer = null;
let manualQuality = null;
let qualityInteracting = false;
let qualityInteractionAt = 0;
let pendingQualityTracks = null;
let statusClearTimer = null;

function setStatus(text, isError = false, autoClearMs = 0) {
    if (statusClearTimer !== null) {
        clearTimeout(statusClearTimer);
        statusClearTimer = null;
    }
    ui.status.textContent = text || '';
    ui.status.style.color = isError ? '#ff8b8b' : '#9aa4b2';
    if (text && new URLSearchParams(location.search).getAll('debug').includes('verbose')) console.log(`[app] ${text}`);
    if (text && autoClearMs > 0) {
        const expected = text;
        statusClearTimer = setTimeout(() => {
            statusClearTimer = null;
            if (ui.status.textContent === expected) setStatus('');
        }, autoClearMs);
    }
}

function setWsStatus(connected) {
    ui.ws.classList.toggle('ws-connected', connected);
    ui.ws.classList.toggle('ws-disconnected', !connected);
}

function setControlsEnabled(enabled) {
    ui.start.disabled = enabled;
    ui.exit.disabled = !enabled;
    for (const button of [ui.pauseVideo, ui.pauseAudio, ui.mute, ui.snapshot, ui.record, ui.fullscreen, ui.stats]) {
        button.disabled = !enabled;
    }
    ui.volume.disabled = !enabled;
    if (!enabled) ui.quality.disabled = true;
}

function updatePauseVideoLabel() {
    ui.pauseVideo.title = videoPaused ? 'Resume Video' : 'Pause Video';
    ui.pauseVideo.innerHTML = videoPaused ? '&#x25B6;' : '&#x23F8;';
}

function updatePauseAudioLabel() {
    ui.pauseAudio.title = audioPaused ? 'Resume Audio' : 'Pause Audio';
    ui.pauseAudio.innerHTML = audioPaused ? '&#x25B6;' : '&#x23F8;';
}

function updateMuteLabel() {
    ui.mute.title = muted ? 'Unmute' : 'Mute';
    ui.mute.innerHTML = muted ? '&#x1F507;' : '&#x1F50A;';
}

// Local playback volume (0-100). Independent of mute, which only flips
// video.muted; dragging the slider to 0 also mutes, raising it unmutes.
function applyVolume(next) {
    const clamped = Math.max(0, Math.min(100, Math.round(Number(next) || 0)));
    volume = clamped;
    if (clamped > 0) lastAudibleVolume = clamped;
    if (player && player.video) player.video.volume = clamped / 100;
    ui.volume.value = String(clamped);
    ui.volume.style.setProperty('--vol', `${clamped}%`);
    ui.volume.title = `Volume ${clamped}%`;
}

async function setMuted(next) {
    if (muted === next) return;
    muted = next;
    try {
        await (muted ? player.mute() : player.unmute());
        updateMuteLabel();
    } catch (error) {
        muted = !muted;
        setStatus(error.message, true);
    }
}

function updateRecordLabel(recording) {
    ui.record.classList.toggle('recording', !!recording);
    ui.record.title = recording ? 'Stop Recording' : 'Record 60s (WebM)';
}

function isQualityInteracting() {
    return qualityInteracting || document.activeElement === ui.quality;
}

function markQualityInteraction() {
    qualityInteractionAt = Date.now();
}

function flushPendingQualityTracks() {
    if (!pendingQualityTracks || isQualityInteracting()) return;
    const pending = pendingQualityTracks;
    pendingQualityTracks = null;
    fillQuality(pending.tracks, pending.activeId, pending.opts);
}

function fillQuality(tracks, activeId, opts = {}) {
    if (isQualityInteracting()) {
        pendingQualityTracks = { tracks, activeId, opts };
        return;
    }
    pendingQualityTracks = null;
    const allowAuto = opts.auto !== false;
    const videos = tracks.filter((track) => track.type === 'video').slice()
        .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    const audios = tracks.filter((track) => track.type === 'audio');
    ui.quality.innerHTML = '';
    if (allowAuto) {
        const autoOption = document.createElement('option');
        autoOption.value = 'auto';
        autoOption.textContent = 'Auto (ABR)';
        ui.quality.appendChild(autoOption);
    }
    for (const track of videos) {
        const option = document.createElement('option');
        option.value = String(track.id);
        option.textContent = track.label || `${track.width || '?'}x${track.height || '?'}`;
        ui.quality.appendChild(option);
    }
    for (const track of audios) {
        const option = document.createElement('option');
        option.value = String(track.id);
        option.textContent = 'Audio only';
        ui.quality.appendChild(option);
    }
    ui.quality.disabled = (videos.length === 0 && audios.length === 0) || !playing;
    const manualStillAvailable = manualQuality !== null &&
        tracks.some((track) => String(track.id) === manualQuality);
    if (manualQuality !== null && !manualStillAvailable) manualQuality = null;
    const desired = manualStillAvailable ? manualQuality
        : (activeId !== undefined && activeId !== null ? String(activeId)
            : (allowAuto ? 'auto' : (videos.length ? String(videos[0].id) : (audios.length ? String(audios[0].id) : ''))));
    if ([...ui.quality.options].some((option) => option.value === desired)) {
        ui.quality.value = desired;
    }
}

function startSync() {
    stopSync();
    syncTimer = setInterval(syncUi, 1000);
    syncUi();
}

function stopSync() {
    if (syncTimer) clearInterval(syncTimer);
    syncTimer = null;
}

async function syncUi() {
    if (!player) return;
    try {
        const state = await player.get_state();
        if (!state.playing) {
            if (performance.now() - playStartedAt < 5000) return;
            playing = false;
            setWsStatus(false);
            setControlsEnabled(false);
            return;
        }
        playing = true;
        setWsStatus(true);
        setControlsEnabled(true);
        // Do not rewrite the select while iOS Safari's native picker is open:
        // its wheel is bound to the element value, and a 1Hz write back to
        // "auto" makes manual selection snap back before change fires.
        if (!isQualityInteracting() && Date.now() - qualityInteractionAt > 1200) {
            const desiredQuality = manualQuality !== null ? manualQuality : state.quality;
            if (desiredQuality && ui.quality.value !== desiredQuality &&
                [...ui.quality.options].some((option) => option.value === desiredQuality)) {
                ui.quality.value = desiredQuality;
            }
        }
        if (videoPaused !== state.videoPaused) {
            videoPaused = state.videoPaused;
            updatePauseVideoLabel();
        }
        if (audioPaused !== state.audioPaused) {
            audioPaused = state.audioPaused;
            updatePauseAudioLabel();
        }
        if (muted !== state.muted) {
            muted = state.muted;
            updateMuteLabel();
        }
        if (statsVisible !== state.statisticsVisible) {
            statsVisible = state.statisticsVisible;
        }
        if (typeof state.recording === 'boolean') {
            updateRecordLabel(state.recording);
        }
        if (ui.p2p.checked !== state.p2p) {
            ui.p2p.checked = state.p2p;
        }
        ui.quality.disabled = ui.quality.options.length <= 1;
    } catch (error) {
        console.warn('[app] state sync failed:', error);
    }
}

function streamNameFromStreamId(raw) {
    if (!raw || /^https?:\/\//i.test(raw)) return '';
    const parts = String(raw).trim().replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    return parts.length >= 2 ? parts[1] : '';
}

function streamNameFromWhepUrl(raw) {
    try {
        const segments = new URL(raw).pathname.split('/').filter(Boolean);
        if (segments[segments.length - 1] === 'whep') segments.pop();
        if (['h264', 'hevc', 'av1'].includes(segments[segments.length - 1])) segments.pop();
        return segments.pop() || '';
    } catch {
        return '';
    }
}

function streamNameFromOptions(options) {
    if (!options || typeof options !== 'object') return '';
    if (options.streamName) return String(options.streamName).trim();
    if (options.stream) return streamNameFromStreamId(options.stream);
    if (options.url) return streamNameFromWhepUrl(options.url);
    return '';
}

function isCompactViewport() {
    if (typeof window === 'undefined') return false;
    return window.innerWidth <= 900 ||
        (window.innerHeight <= 540 && window.innerWidth > window.innerHeight);
}

function viewportForStreamName(streamName) {
    if (isCompactViewport()) {
        return { width: '100%', height: '100%', aspectRatio: null, fit: 'contain' };
    }
    const last = String(streamName || '').trim().slice(-1).toLowerCase();
    if (last === 'h') return { width: 1280, height: 720, fit: 'contain' };
    if (last === 'v') return { width: 720, height: 1280, fit: 'contain' };
    return { width: '100%', height: '100%', aspectRatio: null, fit: 'contain' };
}

async function applyStreamViewport(options) {
    const streamName = streamNameFromOptions(options);
    const viewport = viewportForStreamName(streamName);
    await player.set_viewport(viewport);
    return { streamName, viewport };
}

async function play(options) {
    playStartedAt = performance.now();
    manualQuality = null;
    qualityInteracting = false;
    qualityInteractionAt = 0;
    pendingQualityTracks = null;
    setStatus('Starting...');
    setWsStatus(false);
    try {
        const { streamName, viewport } = await applyStreamViewport(options);
        if (new URLSearchParams(location.search).getAll('debug').includes('verbose')) {
            console.log(`[app] stream=${streamName || '-'} viewport=${viewport.width}x${viewport.height}`);
        }
        await player.play(options);
        playing = true;
        setControlsEnabled(true);
        setStatus('');
        startSync();
    } catch (error) {
        playing = false;
        window.WebRtcPresentation?.detach(player.video);
        setControlsEnabled(false);
        setWsStatus(false);
        setStatus(error.message, true);
        throw error;
    }
}

async function playFromInput() {
    const raw = ui.stream.value.trim();
    if (!raw) {
        setStatus('Enter a stream as appId/streamName (optionally append /h264 or /hevc)', true);
        return;
    }
    const options = /^https?:\/\//i.test(raw)
        ? { url: raw, p2p: ui.p2p.checked, ppcenter: queryPpcenter }
        : { stream: raw, p2p: ui.p2p.checked, ppcenter: queryPpcenter };
    try {
        await play(options);
    } catch {
        // play() already surfaced the error.
    }
}

function signedLinkOptions() {
    const required = ['ppcenter', 'appId', 'streamName', 'txTime', 'txSecret'];
    const values = {};
    for (const key of required) values[key] = (params.get(key) || '').trim();
    const missing = required.filter((key) => !values[key]);
    if (missing.length === required.length) return null;
    if (missing.length > 0) {
        throw new Error(
            'ppcenter, appId, streamName, txTime and txSecret must be provided together' +
            ` (missing: ${missing.join(', ')})`);
    }
    return {
        ppcenter: values.ppcenter || DEFAULT_PPCENTER,
        appId: values.appId,
        streamName: values.streamName,
        txTime: values.txTime,
        txSecret: values.txSecret,
        codec: queryCodec || undefined,
        p2p: ui.p2p.checked,
    };
}

function prefillStreamInput(appId, streamName, codec) {
    const value = [appId, streamName, codec].filter(Boolean).join('/');
    if (value) ui.stream.value = value;
}

async function autoStart() {
    const directUrl = (params.get('url') || '').trim();
    if (directUrl) {
        const options = { url: directUrl, p2p: ui.p2p.checked, ppcenter: queryPpcenter };
        try {
            await play(options);
        } catch {
            // play() already surfaced the error.
        }
        return;
    }

    let options = null;
    try {
        options = signedLinkOptions();
    } catch (error) {
        setStatus(error.message, true);
        return;
    }
    if (options) {
        prefillStreamInput(options.appId, options.streamName, options.codec);
        try {
            await play(options);
        } catch {
            // play() already surfaced the error.
        }
        return;
    }

    if (params.get('autoplay') !== '0') await playFromInput();
}

async function exitPlayback() {
    stopSync();
    playing = false;
    playStartedAt = 0;
    manualQuality = null;
    qualityInteracting = false;
    qualityInteractionAt = 0;
    pendingQualityTracks = null;
    window.WebRtcPresentation?.detach(player.video);
    try {
        // Stop is a real stop, not a warm-session park: keeping the WHEP
        // session alive made the key look like a brief pause.
        await player.exit({ force: true });
    } catch (error) {
        console.warn('[app] exit failed:', error);
    }
    setControlsEnabled(false);
    setWsStatus(false);
    setStatus('Stopped');
    ui.quality.innerHTML = '<option value="auto">Auto</option>';
    ui.quality.disabled = true;
    updateRecordLabel(false);
    updatePauseVideoLabel();
    updatePauseAudioLabel();
}

ui.start.addEventListener('click', playFromInput);

ui.exit.addEventListener('click', exitPlayback);

ui.p2p.addEventListener('change', () => {
    if (!playing) return;
    playStartedAt = performance.now();
    player.connect_p2p(ui.p2p.checked).catch((error) => {
        setStatus(error.message, true);
    });
});

ui.quality.addEventListener('focus', () => {
    qualityInteracting = true;
    markQualityInteraction();
});
ui.quality.addEventListener('touchstart', () => {
    qualityInteracting = true;
    markQualityInteraction();
}, { passive: true });
ui.quality.addEventListener('pointerdown', () => {
    qualityInteracting = true;
    markQualityInteraction();
});
ui.quality.addEventListener('blur', () => {
    qualityInteracting = false;
    markQualityInteraction();
    flushPendingQualityTracks();
});

ui.quality.addEventListener('change', () => {
    qualityInteracting = false;
    markQualityInteraction();
    const target = ui.quality.value;
    manualQuality = target === 'auto' ? null : target;
    flushPendingQualityTracks();
    if (!playing) return;
    player.switch_quality(target).catch((error) => {
        setStatus(error.message, true);
    });
});

ui.pauseVideo.addEventListener('click', async () => {
    videoPaused = !videoPaused;
    try {
        await player.pause_video(videoPaused);
        updatePauseVideoLabel();
    } catch (error) {
        videoPaused = !videoPaused;
        setStatus(error.message, true);
    }
});

ui.pauseAudio.addEventListener('click', async () => {
    audioPaused = !audioPaused;
    try {
        await player.pause_audio(audioPaused);
        updatePauseAudioLabel();
    } catch (error) {
        audioPaused = !audioPaused;
        setStatus(error.message, true);
    }
});

ui.mute.addEventListener('click', () => {
    const next = !muted;
    if (!next && volume === 0) applyVolume(lastAudibleVolume || 100);
    setMuted(next);
});

ui.volume.addEventListener('input', () => {
    applyVolume(ui.volume.value);
    setMuted(volume === 0);
});

ui.snapshot.addEventListener('click', async () => {
    try {
        const blob = await player.snapshot();
        setStatus(blob ? `Snapshot saved (${Math.round(blob.size / 1024)} KB)` : 'Snapshot unavailable before the first frame', !blob);
    } catch (error) {
        setStatus(error.message, true);
    }
});

ui.record.addEventListener('click', async () => {
    try {
        const recording = await player.record();
        updateRecordLabel(recording);
        setStatus(recording ? 'Recording started' : 'Recording stopped');
    } catch (error) {
        setStatus(error.message, true);
    }
});

ui.fullscreen.addEventListener('click', () => {
    (window.WebRtcPresentation?.fullscreen() || player.fullscreen())
        .catch((error) => setStatus(error.message, true));
});

ui.stats.addEventListener('click', async () => {
    statsVisible = !statsVisible;
    try {
        await (statsVisible ? player.show_statistics() : player.hide_statistics());
    } catch (error) {
        statsVisible = !statsVisible;
        setStatus(error.message, true);
    }
});

let debugUploading = false;

function cachedConsoleLog() {
    const dump = window.__PP_DEBUG_LOGS__ && typeof window.__PP_DEBUG_LOGS__.dump === 'function'
        ? window.__PP_DEBUG_LOGS__.dump() : '';
    let pageUrl = window.location.href;
    try {
        const url = new URL(pageUrl);
        if (url.searchParams.has('txSecret')) url.searchParams.set('txSecret', '[redacted]');
        pageUrl = url.toString();
    } catch {}
    const header = [
        '# pplayer console log',
        `time: ${new Date().toISOString()}`,
        `url: ${pageUrl}`,
        `userAgent: ${navigator.userAgent || ''}`,
        `ppcenter: ${queryPpcenter}`,
        `stream: ${ui.stream.value.trim()}`,
        '',
    ].join('\n');
    return header + (dump || '(no console output captured)');
}

async function uploadDebugLog() {
    if (debugUploading) return;
    debugUploading = true;
    setStatus('Uploading console log...');
    try {
        const endpoint = `${queryPpcenter.replace(/\/+$/, '')}/v1/debug/logs/submit`;
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: cachedConsoleLog(),
        });
        const payload = await response.json().catch(() => null);
        if (!response.ok) {
            throw new Error((payload && (payload.message || payload.msg)) || `HTTP ${response.status}`);
        }
        const id = payload && (payload.id || (payload.data && payload.data.id));
        console.log(`[DebugLog] uploaded id=${id}`);
        setStatus(`Console log uploaded: ${id || 'ok'}`, false, 5000);
    } catch (error) {
        setStatus(`Console log upload failed: ${error.message}`, true);
    } finally {
        debugUploading = false;
    }
}

if (ui.debugUpload) ui.debugUpload.addEventListener('click', uploadDebugLog);

ui.stream.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || ui.start.disabled) return;
    event.preventDefault();
    playFromInput();
});

try {
    player = await PPPlayer.create({
        container: '#player',
        // Use only the page's external toolbar, never the browser's native
        // bar (whose click-to-pause would stop the stream when the video
        // surface is clicked). Pause Video/Audio stay in the toolbar.
        controls: false,
        onTracksInfo(tracks, activeId, meta) {
            fillQuality(tracks, activeId, meta || {});
            if (tracks.length) setWsStatus(true);
        },
        onFrameTimestamp() {
            setWsStatus(true);
        },
        onPlaybackLag(_whepUrl, durationMs) {
            console.log(`[Lag] Playback stalled ${durationMs} ms`);
        },
    });
    // Defensive: a click on the video must never toggle play/pause.
    player.root.addEventListener('click', (event) => event.preventDefault());
    setControlsEnabled(false);
    updatePauseVideoLabel();
    updatePauseAudioLabel();
    updateMuteLabel();
    applyVolume(volume);
    updateRecordLabel(false);
    await player.show_statistics();
    statsVisible = true;
    setStatus('');
    await autoStart();
} catch (error) {
    setControlsEnabled(false);
    setWsStatus(false);
    setStatus(`Player failed to start: ${error.message}`, true);
}
