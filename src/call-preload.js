// Preload of the call window: the embedded browser that joins the meeting through its web page, or our own
// page that connects to Nextcloud Talk directly (direct/client.js).
// It injects one function into the page's own JavaScript world before any page script runs. That function
//   - replaces camera and microphone with a caption canvas and silence, so the bot never uses real devices,
//   - taps every remote audio track of the call and hands it over as 16 kHz mono PCM,
//   - reads the signaling messages to learn which track belongs to which participant.
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const config = ipcRenderer.sendSync('call:config');

const captionListeners = [];
const commandListeners = [];
ipcRenderer.on('call:command', (_e, cmd) => commandListeners.forEach((cb) => cb(cmd)));
ipcRenderer.on('call:captions', (_e, state) => captionListeners.forEach((cb) => cb(state)));

contextBridge.exposeInMainWorld('__papagei', {
  pcm: (key, samples) => ipcRenderer.send('call:pcm', key, samples),
  event: (ev) => ipcRenderer.send('call:event', ev),
  onCaptions: (cb) => captionListeners.push(cb),
  onCommand: (cb) => commandListeners.push(cb),
});

// Runs in the page world. Must be self-contained: it is serialized and has no access to this file's scope.
function pageHook(cfg) {
  const bridge = window.__papagei;
  const RATE = 16000;

  // ---------------------------------------------------------------- participants (HPB signaling)
  const offerOwner = new Map(); // SDP origin line -> signaling session id of the publisher
  const screenOwner = new Map(); // the same for offers of screen shares
  const originOf = (sdp) => (/^o=.*$/m.exec(sdp || '') || [''])[0].trim();

  function onSignaling(msg) {
    try {
      if (msg.type === 'event' && msg.event && msg.event.target === 'room' && msg.event.type === 'join') {
        for (const p of msg.event.join || []) {
          const name = (p.user && p.user.displayname) || '';
          if (name) bridge.event({ type: 'name', sid: p.sessionid, name });
        }
      } else if (msg.type === 'message' && msg.message && msg.message.data) {
        const sid = msg.message.sender && msg.message.sender.sessionid;
        const data = msg.message.data;
        if (data.type === 'offer' && data.payload && data.payload.sdp) {
          (data.roomType === 'screen' ? screenOwner : offerOwner).set(originOf(data.payload.sdp), sid);
        } else if (data.type === 'nickChanged' && sid) {
          const name = typeof data.payload === 'string' ? data.payload : data.payload && data.payload.name;
          if (name) bridge.event({ type: 'name', sid, name });
        }
      }
    } catch {}
  }

  const NativeWS = window.WebSocket;
  window.WebSocket = class extends NativeWS {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', (ev) => {
        if (typeof ev.data !== 'string') return;
        try {
          onSignaling(JSON.parse(ev.data));
        } catch {}
      });
    }
  };

  // ---------------------------------------------------------------- remote audio
  let pcCount = 0;
  const tapped = new WeakSet();

  function downsample(input, rate) {
    if (rate === RATE) return input;
    const ratio = rate / RATE;
    const out = new Float32Array(Math.floor(input.length / ratio));
    if (Number.isInteger(ratio)) {
      for (let i = 0; i < out.length; i++) {
        let sum = 0;
        for (let j = 0; j < ratio; j++) sum += input[i * ratio + j];
        out[i] = sum / ratio;
      }
    } else {
      for (let i = 0; i < out.length; i++) {
        const pos = i * ratio;
        const a = Math.floor(pos);
        const b = Math.min(a + 1, input.length - 1);
        out[i] = input[a] + (input[b] - input[a]) * (pos - a);
      }
    }
    return out;
  }

  async function tap(track, key) {
    if (tapped.has(track)) return;
    tapped.add(track);
    bridge.event({ type: 'track', key });
    const reader = new MediaStreamTrackProcessor({ track: track.clone() }).readable.getReader();
    let batch = [];
    let batched = 0;
    try {
      for (;;) {
        const { value: frame, done } = await reader.read();
        if (done) break;
        const mono = new Float32Array(frame.numberOfFrames);
        frame.copyTo(mono, { planeIndex: 0, format: 'f32-planar' });
        const rate = frame.sampleRate;
        frame.close();
        const part = downsample(mono, rate);
        batch.push(part);
        batched += part.length;
        if (batched >= RATE / 10) {
          const out = new Float32Array(batched);
          let off = 0;
          for (const p of batch) {
            out.set(p, off);
            off += p.length;
          }
          batch = [];
          batched = 0;
          bridge.pcm(key, out);
        }
      }
    } catch (e) {
      bridge.event({ type: 'log', text: `audio tap failed: ${e.message}` });
    }
    bridge.event({ type: 'trackEnded', key });
  }

  const NativePC = window.RTCPeerConnection;
  const Hooked = class extends NativePC {
    constructor(...args) {
      super(...args);
      this.__csKey = `pc${++pcCount}`;
      if (cfg.debug) bridge.event({ type: 'log', text: `peer connection ${pcCount}` });
      if (cfg.debug) (window.__papageiPcs = window.__papageiPcs || []).push(this);
      this.addEventListener('track', (ev) => {
        if (ev.track.kind === 'audio') tap(ev.track, this.__csKey);
      });
    }

    setRemoteDescription(desc, ...rest) {
      const origin = desc && desc.type === 'offer' ? originOf(desc.sdp) : '';
      const sid = origin && offerOwner.get(origin);
      if (sid) this.__csKey = sid;
      const sharer = origin && screenOwner.get(origin);
      if (sharer) {
        // somebody else shares a screen (our own share keeps running): its sound belongs to that participant
        this.__csKey = `${sharer}:screen`;
      }
      return super.setRemoteDescription(desc, ...rest);
    }
  };
  window.RTCPeerConnection = Hooked;
  if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = Hooked;

  // ---------------------------------------------------------------- joining (Nextcloud Talk web client)
  // Fills in the guest name where the page asks for one and presses the join button of the device check.
  // Stops as soon as the call is connected (first peer connection) or after two minutes.
  function setValue(input, value) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const visible = (el) => !!el && el.getClientRects().length > 0;
  const joinStarted = Date.now();
  // survives the reload after the password form, so a wrong password is sent once and not in a loop
  let passwordSent = false;
  const passwordTries = () => Number(sessionStorage.getItem('papageiPasswordTries') || 0);
  const joinTimer = setInterval(() => {
    if (cfg.direct) return clearInterval(joinTimer); // no web page to click through
    if (pcCount > 0 || Date.now() - joinStarted > 120000) return clearInterval(joinTimer);
    try {
      // password-protected room: Nextcloud shows its password page before the room
      const pw = document.querySelector('form input[type="password"][name="password"]');
      if (visible(pw)) {
        if (passwordSent) return; // submitted from this page, waiting for the server's answer
        if (!cfg.roomPassword || passwordTries() >= 1) {
          bridge.event({ type: 'password', wrong: passwordTries() >= 1 });
          return clearInterval(joinTimer);
        }
        passwordSent = true;
        sessionStorage.setItem('papageiPasswordTries', String(passwordTries() + 1));
        setValue(pw, cfg.roomPassword);
        const form = pw.closest('form');
        const send = form.querySelector('button[type="submit"], input[type="submit"]');
        if (send) send.click();
        else form.submit();
        return;
      }
      for (const input of document.querySelectorAll('.modal-container input.input-field__input[type="text"], [role="dialog"] input.input-field__input[type="text"]')) {
        if (visible(input) && !input.value) setValue(input, cfg.botName);
      }
      const submit = document.querySelector('.modal-container button.submit-button:not([disabled])');
      if (visible(submit)) return submit.click();
      const buttons = [...document.querySelectorAll('button[class*="start-call-button"]:not([disabled]), button[class*="join-call"]:not([disabled])')].filter(visible);
      const inDialog = buttons.filter((b) => b.closest('.modal-container, [role="dialog"]'));
      const target = inDialog[0] || buttons[0];
      if (target && !target.className.includes('leave')) {
        if (cfg.debug) bridge.event({ type: 'log', text: `click ${target.className} | ${target.innerText.trim()}` });
        target.click();
      }
    } catch {}
  }, 1500);

  // ---------------------------------------------------------------- caption surfaces
  // Two canvases with the same content: "screen" uses the whole picture (a screen share is shown uncropped),
  // "camera" keeps everything in a centred column because call clients crop camera tiles at the sides.
  const W = 1280;
  const H = 720;
  function surface(margin, scale, bottom) {
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    return { canvas, ctx: canvas.getContext('2d'), margin, scale, bottom, used: false };
  }
  const screen = surface(48, 1, H - 20);
  const camera = surface(Math.round((W * (1 - cfg.cameraSafeWidth)) / 2), cfg.cameraScale, H - 70); // call clients put the participant's name over the bottom edge
  let ctx = screen.ctx;
  let M = screen.margin;
  let captions = { lines: [], layout: cfg.layout, status: '' };
  const outputMode = () => captions.videoOutput || cfg.videoOutput;
  let videoStartedAt = 0;
  const logo = new Image();
  logo.src = cfg.logoDataUrl;
  const parrot = new Image();
  parrot.src = cfg.parrotDataUrl;

  const palette = (i) => cfg.colors.speakers[(i || 0) % cfg.colors.speakers.length];

  function wrap(text, maxWidth) {
    const lines = [];
    let line = '';
    for (const word of text.split(/\s+/)) {
      const probe = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(probe).width > maxWidth) {
        lines.push(line);
        line = word;
      } else {
        line = probe;
      }
    }
    if (line) lines.push(line);
    return lines;
  }

  function header(scale) {
    ctx.fillStyle = cfg.colors.background;
    ctx.fillRect(0, 0, W, H);
    // left: the parrot and the product name; right: what it does and whose it is
    let x = M;
    if (parrot.complete && parrot.naturalWidth) {
      ctx.drawImage(parrot, x, 10, 54, 54);
      x += 64;
    }
    ctx.fillStyle = cfg.colors.text;
    ctx.font = 'bold 28px "Segoe UI", sans-serif';
    ctx.fillText(cfg.texts.product, x, 48);
    x += ctx.measureText(cfg.texts.product).width + 16;
    ctx.fillStyle = cfg.colors.muted;
    ctx.font = '20px "Segoe UI", sans-serif';
    ctx.fillText(captions.status || cfg.texts.title, x, 47);
    if (logo.complete && logo.naturalWidth) {
      const h = 30;
      const w = (logo.naturalWidth / logo.naturalHeight) * h;
      ctx.drawImage(logo, W - M - w, 24, w, h);
      ctx.textAlign = 'right';
      ctx.font = '16px "Segoe UI", sans-serif';
      ctx.fillText('by', W - M - w - 8, 46);
      ctx.textAlign = 'left';
    }
    ctx.fillStyle = cfg.colors.rule;
    ctx.fillRect(M, 72, W - 2 * M, 2);
  }

  function drawNotice(scale) {
    header(scale);
    // the parrot looks in from the right; the text keeps clear of it
    const art = Math.round(300 * scale);
    const textW = W - 2 * M - art - 30;
    if (parrot.complete && parrot.naturalWidth) ctx.drawImage(parrot, W - M - art, Math.round((H + 74 - art) / 2), art, art);
    ctx.fillStyle = cfg.colors.text;
    const titleSize = Math.round(46 * scale);
    const bodySize = Math.round(32 * scale);
    ctx.font = `bold ${titleSize}px "Segoe UI", sans-serif`;
    let y = 100 + Math.round(titleSize * 1.5);
    const texts = outputMode() === 'none' ? cfg.texts.silent : cfg.texts.live;
    for (const l of wrap(texts.noticeTitle, textW)) {
      ctx.fillText(l, M, y);
      y += Math.round(titleSize * 1.25);
    }
    y += Math.round(bodySize * 0.6);
    ctx.font = `${bodySize}px "Segoe UI", sans-serif`;
    for (const para of texts.noticeBody) {
      for (const l of wrap(para, textW)) {
        ctx.fillText(l, M, y);
        y += Math.round(bodySize * 1.35);
      }
      y += Math.round(bodySize * 0.55);
    }
  }

  // Draws caption rows into the area between top and bottom, newest at the bottom, as many as fit.
  // rows: { speaker, color, left, right, final }. With two columns the original is left and the translation
  // right. The speaker's name appears once per run of sentences, not above every sentence; with two columns
  // it sits in the middle because it belongs to both texts.
  function drawRows(rows, top, bottom, size, twoCols) {
    const lineH = Math.round(size * 1.3);
    const nameSize = Math.round(size * 0.66);
    const nameH = nameSize + Math.round(size * 0.45);
    const rowGap = Math.round(size * 0.3);
    const groupGap = Math.round(size * 0.75);
    const gap = Math.round(size * 1.6);
    const colW = twoCols ? (W - 2 * M - gap) / 2 : W - 2 * M;
    const rightX = M + colW + gap;
    const body = `${size}px "Segoe UI", sans-serif`;
    ctx.font = body;
    const blocks = rows.map((r, i) => {
      const left = wrap(r.left, colW);
      const right = twoCols && r.right ? wrap(r.right, colW) : [];
      return { r, left, right, textH: Math.max(left.length, right.length) * lineH, named: i === 0 || rows[i - 1].speaker !== r.speaker };
    });
    // take rows from the bottom while they fit; the topmost one always carries a name
    const room = bottom - top;
    let used = 0;
    let first = blocks.length;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const blk = blocks[i];
      if (used + blk.textH + nameH > room) break;
      used += blk.textH + (blk.named ? nameH + groupGap : rowGap);
      first = i;
    }
    if (first === blocks.length) return;
    let total = 0;
    for (let i = first; i < blocks.length; i++) {
      const named = blocks[i].named || i === first;
      total += blocks[i].textH + (named ? nameH + (i > first ? groupGap : 0) : rowGap);
    }
    if (twoCols) {
      ctx.fillStyle = cfg.colors.rule;
      ctx.fillRect(W / 2 - 1, top, 2, bottom - top);
    }
    let y = Math.max(top, bottom - total);
    for (let i = first; i < blocks.length; i++) {
      const blk = blocks[i];
      const colors = palette(blk.r.color);
      if (blk.named || i === first) {
        if (i > first) y += groupGap;
        ctx.font = `bold ${nameSize}px "Segoe UI", sans-serif`;
        if (twoCols) {
          const w = ctx.measureText(blk.r.speaker).width + 28;
          ctx.fillStyle = cfg.colors.background;
          ctx.fillRect(W / 2 - w / 2, y - 2, w, nameH + 2);
          ctx.textAlign = 'center';
        }
        ctx.fillStyle = colors.name;
        ctx.fillText(blk.r.speaker, twoCols ? W / 2 : M, y + nameSize);
        ctx.textAlign = 'left';
        y += nameH;
      } else {
        y += rowGap;
      }
      ctx.font = body;
      ctx.fillStyle = colors.text;
      ctx.globalAlpha = blk.r.final ? 1 : 0.6;
      blk.left.forEach((t, j) => ctx.fillText(t, M, y + (j + 1) * lineH - Math.round(size * 0.3)));
      ctx.globalAlpha = 1;
      blk.right.forEach((t, j) => ctx.fillText(t, rightX, y + (j + 1) * lineH - Math.round(size * 0.3)));
      y += blk.textH;
    }
  }

  // paused: nothing is being written down; said large, so that it is seen at a glance
  function drawPaused(scale) {
    header(scale);
    const titleSize = Math.round(64 * scale);
    const bodySize = Math.round(30 * scale);
    const textW = W - 2 * M;
    ctx.font = `${bodySize}px "Segoe UI", sans-serif`;
    const body = captions.paused.body.map((para) => wrap(para, textW));
    const bodyH = body.reduce((h, lines) => h + lines.length * Math.round(bodySize * 1.35) + Math.round(bodySize * 0.55), 0);
    const bar = Math.round(90 * scale);
    let y = Math.round((H + 74 - (bar + titleSize * 1.9 + bodyH)) / 2);
    // the pause sign: two bars
    ctx.fillStyle = cfg.colors.muted;
    const bw = Math.round(bar * 0.3);
    ctx.fillRect(W / 2 - bw * 1.5, y, bw, bar);
    ctx.fillRect(W / 2 + bw * 0.5, y, bw, bar);
    y += bar + Math.round(titleSize * 1.3);
    ctx.textAlign = 'center';
    ctx.fillStyle = cfg.colors.text;
    ctx.font = `bold ${titleSize}px "Segoe UI", sans-serif`;
    ctx.fillText(captions.paused.title, W / 2, y);
    y += Math.round(titleSize * 0.6);
    ctx.font = `${bodySize}px "Segoe UI", sans-serif`;
    ctx.fillStyle = cfg.colors.muted;
    for (const lines of body) {
      y += Math.round(bodySize * 0.55);
      for (const l of lines) {
        y += Math.round(bodySize * 1.35);
        ctx.fillText(l, W / 2, y);
      }
    }
    ctx.textAlign = 'left';
  }

  function drawSurface(s) {
    ctx = s.ctx;
    M = s.margin;
    if (captions.paused) return drawPaused(s.scale);
    // without live output the notice stays on the bot's camera for the whole call
    if (outputMode() === 'none' || (videoStartedAt && Date.now() - videoStartedAt < cfg.noticeSeconds * 1000)) return drawNotice(s.scale);
    header(s.scale);
    const lines = captions.lines;
    const size = Math.round((captions.fontSize || cfg.fontSize) * s.scale);
    const original = lines.filter((l) => l.text).map((l) => ({ speaker: l.speaker, color: l.color, left: l.text, right: l.translation, final: l.final }));
    const translated = lines.filter((l) => l.translation).map((l) => ({ speaker: l.speaker, color: l.color, left: l.translation, final: true }));
    if (captions.layout === 'side') {
      drawRows(original, 90, s.bottom, size, true);
    } else if (captions.layout === 'both') {
      const mid = Math.round((s.bottom + 94) / 2);
      drawRows(original, 90, mid - 10, size, false);
      ctx.fillStyle = cfg.colors.rule;
      ctx.fillRect(M, mid, W - 2 * M, 2);
      drawRows(translated, mid + 14, s.bottom, size, false);
    } else if (captions.layout === 'translation') {
      drawRows(translated, 90, s.bottom, size, false);
    } else {
      drawRows(original, 90, s.bottom, size, false);
    }
  }

  function draw() {
    drawSurface(screen);
    drawSurface(camera);
  }

  bridge.onCaptions((state) => {
    captions = state;
  });
  logo.onload = draw;
  parrot.onload = draw;
  setInterval(draw, 250);
  draw();

  // ---------------------------------------------------------------- fake camera, microphone and screen
  let silence = null;
  function silentAudioTrack() {
    if (!silence) {
      const ac = new AudioContext();
      silence = ac.createMediaStreamDestination();
      const gain = ac.createGain();
      gain.gain.value = 0;
      const osc = ac.createOscillator();
      osc.connect(gain).connect(silence);
      osc.start();
    }
    return silence.stream.getAudioTracks()[0].clone();
  }

  // The page compares a track's device id with the device it asked for and asks again when they differ,
  // so every track we hand out reports the fake device's id.
  function asDevice(track, deviceId, extra = {}) {
    const settings = track.getSettings.bind(track);
    const clone = track.clone.bind(track);
    track.getSettings = () => ({ ...settings(), deviceId, groupId: 'papagei', ...extra });
    track.clone = () => asDevice(clone(), deviceId, extra);
    return track;
  }

  // shown = participants will see this track; the notice time starts with the first track they see
  function videoTrack(s, deviceId, extra, shown = true) {
    if (!videoStartedAt && shown) videoStartedAt = Date.now();
    s.used = true;
    const track = s.canvas.captureStream(8).getVideoTracks()[0];
    try {
      track.contentHint = 'text';
    } catch {}
    return asDevice(track, deviceId, extra);
  }

  const wantCamera = () => {
    const mode = outputMode();
    return mode === 'camera' || mode === 'both' || mode === 'none';
  };
  let screenTrack = null;
  const wantScreen = () => {
    const mode = outputMode();
    return mode === 'screen' || mode === 'both';
  };
  const md = navigator.mediaDevices;
  md.getUserMedia = async (constraints = {}) => {
    if (cfg.debug) bridge.event({ type: 'log', text: `getUserMedia ${JSON.stringify(constraints)}` });
    const stream = new MediaStream();
    if (constraints.audio) stream.addTrack(asDevice(silentAudioTrack(), 'papagei-mic'));
    // the camera always exists for Talk; whether it is switched on follows the output setting (see the timer below)
    if (constraints.video) {
      stream.addTrack(videoTrack(camera, 'papagei-captions', undefined, wantCamera()));
      if (wantCamera()) bridge.event({ type: 'video', kind: 'camera' });
    }
    return stream;
  };
  md.getDisplayMedia = async () => {
    screenTrack = videoTrack(screen, 'papagei-screen', { displaySurface: 'monitor' });
    const stream = new MediaStream([screenTrack]);
    bridge.event({ type: 'video', kind: 'screen share' });
    return stream;
  };
  const fakeDevice = (kind, id) => ({ deviceId: id, groupId: 'papagei', kind, label: 'Papagei', toJSON() { return { deviceId: id, groupId: 'papagei', kind, label: 'Papagei' }; } });
  md.enumerateDevices = async () => [fakeDevice('audioinput', 'papagei-mic')].concat([fakeDevice('videoinput', 'papagei-captions')]);

  // Keeps screen share and camera in step with the chosen output, also when it is changed during the call.
  // Nextcloud Talk: the share starts with the button with the monitor icon and ends when its track ends;
  // the camera is the video button of the call bar, which shows the plain video icon while the camera is on.
  let lastShareClick = 0;
  let lastVideoClick = 0;
  setInterval(() => {
    if (cfg.direct || pcCount === 0) return; // the direct client switches its outputs itself
    const sharing = !!screenTrack && screenTrack.readyState === 'live';
    if (wantScreen() && !sharing && Date.now() - lastShareClick > 6000) {
      const button = document.querySelector('button:has(.monitor-share-icon):not([disabled])');
      if (button && visible(button)) {
        lastShareClick = Date.now();
        button.click();
      }
    } else if (!wantScreen() && sharing) {
      screenTrack.stop();
      screenTrack.dispatchEvent(new Event('ended'));
      screenTrack = null;
      bridge.event({ type: 'log', text: 'screen share stopped' });
    }
    const video = document.querySelector('button.video-control-button:not([disabled])');
    if (video && visible(video) && Date.now() - lastVideoClick > 4000) {
      const on = !!video.querySelector('.video-icon');
      if (on !== wantCamera()) {
        lastVideoClick = Date.now();
        video.click();
        bridge.event({ type: 'log', text: `camera ${on ? 'off' : 'on'}` });
      }
    }
  }, 2000);

  if (cfg.direct) {
    // our own client: hand it the configuration and the output wishes, and show both pictures in its window
    window.__papageiDirect = { cfg: cfg.direct, wantCamera, wantScreen };
    document.addEventListener('DOMContentLoaded', () => document.body.append(screen.canvas, camera.canvas));
  } else {
    // Talk's web page: everything above depends on a handful of its buttons. Say so by name when one is
    // missing (a Talk update changed the page), instead of silently not joining, switching or leaving.
    const started = Date.now();
    let joinedAt = 0;
    const check = setInterval(() => {
      const joined = visible(document.querySelector('button.leave-call'));
      if (!joined) {
        const waitingForPassword = !!document.querySelector('form input[type="password"][name="password"]');
        if (Date.now() - started > 60000 && !waitingForPassword) {
          clearInterval(check);
          bridge.event({ type: 'webCheck', joined: false });
        }
        return;
      }
      joinedAt = joinedAt || Date.now();
      if (Date.now() - joinedAt < 6000) return;
      clearInterval(check);
      const missing = [];
      if (!document.querySelector('button.video-control-button')) missing.push('camera');
      if (!document.querySelector('button:has(.monitor-share-icon), button:has(.monitor-off-icon)')) missing.push('screen share');
      if (missing.length) bridge.event({ type: 'webCheck', joined: true, missing });
    }, 3000);
  }

  bridge.event({ type: 'log', text: 'page hook installed' });
}

contextBridge.executeInMainWorld({ func: pageHook, args: [config] });
