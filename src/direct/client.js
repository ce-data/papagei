// Direct Nextcloud Talk client: takes part in a call without Talk's web page.
// It speaks the protocol of the Talk signalling server (the "high-performance backend", HPB) over a WebSocket
// and exchanges media with its media server through WebRTC:
//   - one "publisher" connection sends the caption picture as the bot's camera,
//   - a second one sends it as a screen share,
//   - one "subscriber" connection per participant receives their sound.
// Joining and leaving the room and the call (Talk's HTTP API) is done by the main process (talk-direct.js).
// The page hook (call-preload.js) is active here as well: it supplies the caption picture as camera and screen
// and taps the sound of every incoming connection, so this file only has to build the connections.
(() => {
  'use strict';
  const bridge = window.__papagei;
  const env = window.__papageiDirect;
  const cfg = env.cfg;

  const log = (text) => bridge.event({ type: 'log', text });
  const debug = (text) => cfg.debug && log(`direct: ${text}`);
  const tell = (step, extra = {}) => bridge.event({ type: 'direct', step, ...extra });

  const WITH_MEDIA = 2 | 4; // call flags: with audio, with video

  let ws = null;
  let nextId = 1;
  let sessionId = ''; // our id at the signalling server
  let resumeId = '';
  let closing = false;
  let inCall = false;
  let reconnects = 0;
  const callbacks = new Map(); // request id -> handler of the answer
  const users = new Map(); // signalling session id -> last known call state of that participant
  const roomSessions = new Map(); // Talk session id -> signalling session id
  const subscribers = new Map(); // "<session id>|<video or screen>" -> { pc, sid, timer }
  const screenOffered = new Set(); // participants who were told to fetch our screen share
  let camera = null; // publisher: { pc, sid, sender, channel, answered, timer, on }
  let screen = null;
  let cameraTrack = null;

  // ------------------------------------------------------------------ signalling
  function send(msg, onAnswer) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (onAnswer) {
      msg.id = String(nextId++);
      callbacks.set(msg.id, onAnswer);
    }
    ws.send(JSON.stringify(msg));
  }
  const sendTo = (sessionid, data) => send({ type: 'message', message: { recipient: { type: 'session', sessionid }, data } });
  const sendRoom = (data) => send({ type: 'message', message: { recipient: { type: 'room' }, data } });

  function connect() {
    ws = new WebSocket(cfg.url);
    let helloSent = false;
    const hello = (v2) => {
      if (helloSent) return;
      helloSent = true;
      if (resumeId) return send({ type: 'hello', hello: { version: '1.0', resumeid: resumeId } }, onHello);
      const version = (v2 && cfg.hello['2.0']) || !cfg.hello['1.0'] ? '2.0' : '1.0';
      send({ type: 'hello', hello: { version, auth: { url: cfg.backendUrl, params: cfg.hello[version] } } }, onHello);
    };
    ws.onopen = () => {
      // newer servers greet first and say which login versions they take; older ones wait for our hello
      if (cfg.hello['2.0']) setTimeout(() => hello(false), 3000);
      else hello(false);
    };
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === 'welcome') return hello(((msg.welcome && msg.welcome.features) || []).includes('hello-v2'));
      try {
        handle(msg);
      } catch (e) {
        debug(`message failed: ${e.message}`);
      }
    };
    ws.onclose = () => {
      if (closing) return;
      // the media connections live on without the signalling connection: come back and resume the session
      if (++reconnects > 8) return tell('failed', { text: 'signalling connection lost' });
      setTimeout(connect, Math.min(1000 * reconnects, 5000));
    };
  }

  function onHello(msg) {
    if (msg.type !== 'hello') {
      const text = (msg.error && (msg.error.message || msg.error.code)) || 'login refused';
      if (resumeId) {
        resumeId = '';
        return tell('failed', { text: `session lost (${text})` });
      }
      return tell('failed', { text });
    }
    const resumed = !!resumeId && msg.hello.sessionid === sessionId;
    sessionId = msg.hello.sessionid;
    resumeId = msg.hello.resumeid || '';
    reconnects = 0;
    const features = (msg.hello.server && msg.hello.server.features) || [];
    if (!features.includes('mcu')) return tell('unsupported', { text: 'no media server' });
    if (resumed) return debug('signalling session resumed');
    send({ type: 'room', room: { roomid: cfg.token, sessionid: cfg.talkSessionId } }, (answer) => {
      if (answer.type !== 'room') return tell('failed', { text: (answer.error && (answer.error.message || answer.error.code)) || 'room refused' });
      tell('roomJoined');
    });
  }

  let namesTimer = null;
  function askNames() {
    clearTimeout(namesTimer);
    namesTimer = setTimeout(() => tell('names'), 1500);
  }

  function handle(msg) {
    if (msg.id && callbacks.has(msg.id)) {
      const cb = callbacks.get(msg.id);
      callbacks.delete(msg.id);
      return cb(msg);
    }
    if (msg.type === 'message' && msg.message && msg.message.data) {
      return onPeerMessage(msg.message.data, (msg.message.sender && msg.message.sender.sessionid) || '');
    }
    if (msg.type === 'bye') return closing || tell('ended', { reason: 'removed' });
    if (msg.type === 'error') {
      const code = (msg.error && msg.error.code) || '';
      debug(`server error ${code}`);
      if (code === 'not_allowed' && !handle.warned) {
        handle.warned = true;
        tell('notAllowed');
      }
      return;
    }
    if (msg.type !== 'event' || !msg.event) return;
    const ev = msg.event;
    if (ev.target === 'room' && ev.type === 'join') {
      for (const p of ev.join || []) {
        if (p.roomsessionid) roomSessions.set(p.roomsessionid, p.sessionid);
      }
      askNames();
    } else if (ev.target === 'room' && ev.type === 'leave') {
      for (const sid of ev.leave || []) {
        users.delete(sid);
        dropParticipant(sid);
      }
    } else if (ev.target === 'participants' && ev.type === 'update') {
      const update = ev.update || {};
      if (update.all) {
        if (update.incall === 0) tell('ended', { reason: 'ended' });
        return;
      }
      for (const u of update.users || []) {
        const sid = u.sessionId || u.sessionid;
        if (sid) users.set(sid, u);
      }
      sync();
    } else if (ev.target === 'roomlist' && ev.type === 'disinvite') {
      tell('ended', { reason: 'removed' });
    }
  }

  // ------------------------------------------------------------------ the other participants (we only listen)
  const others = () => [...users].filter(([sid, u]) => sid !== sessionId && u.inCall);

  function sync() {
    if (!inCall) return;
    for (const [sid, u] of users) {
      if (sid === sessionId) continue;
      if (!u.inCall) {
        dropParticipant(sid);
        continue;
      }
      if (u.inCall & WITH_MEDIA && !subscribers.has(`${sid}|video`)) requestOffer(sid);
      if (screen && screen.answered && !screenOffered.has(sid)) {
        screenOffered.add(sid);
        sendTo(sid, { type: 'sendoffer', roomType: 'screen' });
      }
    }
  }

  // Asks the media server for the participant's stream; repeated until the offer arrives.
  function requestOffer(sid) {
    const ask = () => sendTo(sid, { type: 'requestoffer', roomType: 'video' });
    const entry = { pc: null, sid: '', timer: null };
    entry.timer = setInterval(() => {
      if (!entry.pc || ['failed', 'closed'].includes(entry.pc.connectionState)) ask();
    }, 10000);
    subscribers.set(`${sid}|video`, entry);
    ask();
  }

  function closeSubscriber(key) {
    const entry = subscribers.get(key);
    if (!entry) return;
    clearInterval(entry.timer);
    if (entry.pc) entry.pc.close();
    if (entry.player) entry.player.srcObject = null;
    subscribers.delete(key);
  }

  function dropParticipant(sid) {
    closeSubscriber(`${sid}|video`);
    closeSubscriber(`${sid}|screen`);
    screenOffered.delete(sid);
  }

  const candidatePayload = (c) => ({ candidate: { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex } });

  async function onOffer(data, from) {
    const key = `${from}|${data.roomType}`;
    let entry = subscribers.get(key);
    if (!entry) {
      entry = { pc: null, sid: '', timer: null };
      subscribers.set(key, entry);
    }
    if (entry.pc) entry.pc.close();
    const pc = new RTCPeerConnection({ iceServers: cfg.iceServers });
    entry.pc = pc;
    entry.sid = data.sid;
    const reply = (type, payload) => sendTo(from, { to: from, sid: data.sid, roomType: data.roomType, type, payload });
    pc.onicecandidate = (ev) => ev.candidate && reply('candidate', candidatePayload(ev.candidate));
    // Chromium only decodes incoming sound that something plays: give every audio track a player
    // (the window itself is muted, nothing is heard on this computer)
    pc.addEventListener('track', (ev) => {
      if (ev.track.kind !== 'audio') return;
      const player = new Audio();
      player.srcObject = new MediaStream([ev.track]);
      player.play().catch(() => {});
      entry.player = player;
    });
    await pc.setRemoteDescription({ type: 'offer', sdp: data.payload.sdp });
    // the bot only needs the sound: do not receive (and decode) anybody's picture
    for (const t of pc.getTransceivers()) {
      if (t.receiver && t.receiver.track && t.receiver.track.kind === 'video') t.direction = 'inactive';
    }
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    reply('answer', { type: 'answer', sdp: answer.sdp, nick: cfg.botName });
  }

  function onPeerMessage(data, from) {
    if (data.type === 'offer' && data.payload && data.payload.sdp) {
      onOffer(data, from).catch((e) => debug(`offer from ${from} failed: ${e.message}`));
    } else if (data.type === 'answer' && from === sessionId) {
      const p = data.roomType === 'screen' ? screen : camera;
      if (!p || (data.sid && data.sid !== p.sid)) return;
      p.pc
        .setRemoteDescription({ type: 'answer', sdp: data.payload.sdp })
        .then(() => {
          p.answered = true;
          clearInterval(p.timer);
          if (p === screen) sync();
        })
        .catch((e) => debug(`answer failed: ${e.message}`));
    } else if (data.type === 'candidate' && data.payload && data.payload.candidate) {
      let pc = null;
      if (from === sessionId) pc = ((data.roomType === 'screen' ? screen : camera) || {}).pc;
      else pc = (subscribers.get(`${from}|${data.roomType}`) || {}).pc;
      if (pc) pc.addIceCandidate(data.payload.candidate).catch(() => {});
    } else if (data.type === 'unshareScreen') {
      closeSubscriber(`${from}|screen`);
    }
  }

  // ------------------------------------------------------------------ what the bot shows
  // A publisher sends one video track to the media server. The offer goes to our own session id;
  // it is sent again from scratch until the server answers, as Talk's own client does.
  function createPublisher(roomType, track) {
    const p = { roomType, pc: null, sid: '', sender: null, channel: null, answered: false, timer: null, on: !!track, track };
    const start = () => {
      if (p.pc) p.pc.close();
      const pc = new RTCPeerConnection({ iceServers: cfg.iceServers });
      p.pc = pc;
      p.sid = `${Date.now()}${roomType}`;
      p.answered = false;
      const sid = p.sid;
      const message = (type, payload) => sendTo(sessionId, { to: sessionId, sid, roomType, ...(roomType === 'screen' ? { broadcaster: sessionId } : {}), type, payload });
      p.sender = pc.addTransceiver(p.on && p.track ? p.track : 'video', { direction: 'sendonly' }).sender;
      // Talk clients tell each other over this channel whether camera and microphone are on
      if (roomType === 'video') p.channel = pc.createDataChannel('status');
      pc.onicecandidate = (ev) => ev.candidate && message('candidate', candidatePayload(ev.candidate));
      pc.onconnectionstatechange = () => {
        debug(`${roomType} publisher ${pc.connectionState}`);
        if (pc.connectionState === 'failed' && p.pc === pc && !closing) restart();
      };
      pc.createOffer()
        .then((offer) => pc.setLocalDescription(offer).then(() => message('offer', { type: 'offer', sdp: offer.sdp, nick: cfg.botName })))
        .catch((e) => debug(`offer failed: ${e.message}`));
    };
    const restart = () => {
      clearInterval(p.timer);
      p.timer = setInterval(start, 10000);
      start();
    };
    p.close = () => {
      clearInterval(p.timer);
      if (p.pc) p.pc.close();
      p.pc = null;
    };
    restart();
    return p;
  }

  async function captionCamera() {
    if (!cameraTrack) cameraTrack = (await navigator.mediaDevices.getUserMedia({ video: { deviceId: 'papagei-captions' } })).getVideoTracks()[0];
    return cameraTrack;
  }

  // Keeps camera picture and screen share in step with the chosen output, also when it changes during the call.
  let busy = false;
  async function applyOutput() {
    if (!inCall || closing || busy) return;
    busy = true;
    try {
      const wantCamera = env.wantCamera();
      if (!camera) {
        // the camera connection always exists; while the camera is off it simply carries no picture
        camera = createPublisher('video', wantCamera ? await captionCamera() : null);
        if (wantCamera) log('camera on');
      } else if (camera.on !== wantCamera) {
        camera.on = wantCamera;
        camera.track = wantCamera ? await captionCamera() : null;
        await camera.sender.replaceTrack(camera.track);
        if (camera.channel && camera.channel.readyState === 'open') camera.channel.send(JSON.stringify({ type: wantCamera ? 'videoOn' : 'videoOff' }));
        for (const [sid] of others()) sendTo(sid, { to: sid, roomType: 'video', type: wantCamera ? 'unmute' : 'mute', payload: { name: 'video' } });
        log(`camera ${wantCamera ? 'on' : 'off'}`);
      }
      const wantScreen = env.wantScreen();
      if (wantScreen && !screen) {
        const track = (await navigator.mediaDevices.getDisplayMedia()).getVideoTracks()[0];
        screen = createPublisher('screen', track);
      } else if (!wantScreen && screen) {
        stopScreen();
        log('screen share stopped');
      }
    } catch (e) {
      debug(`output failed: ${e.message}`);
    }
    busy = false;
  }

  function stopScreen() {
    if (!screen) return;
    sendRoom({ roomType: 'screen', type: 'unshareScreen' });
    screen.close();
    if (screen.track) screen.track.stop();
    screen = null;
    screenOffered.clear();
  }

  // ------------------------------------------------------------------ commands of the main process
  bridge.onCommand((cmd) => {
    if (cmd.type === 'callJoined') {
      inCall = true;
      sync();
      applyOutput();
      setInterval(applyOutput, 1000);
    } else if (cmd.type === 'participants') {
      for (const p of cmd.list || []) {
        for (const talkSession of p.sessionIds || []) {
          const sid = roomSessions.get(talkSession);
          if (sid && p.displayName) bridge.event({ type: 'name', sid, name: p.displayName, inCall: !!p.inCall });
        }
      }
    } else if (cmd.type === 'leave') {
      closing = true;
      stopScreen();
      if (camera) camera.close();
      for (const key of [...subscribers.keys()]) closeSubscriber(key);
      send({ type: 'bye', bye: {} });
      setTimeout(() => ws && ws.close(), 150);
    }
  });

  if (cfg.debug) window.__papageiDirectState = () => ({ sessionId, inCall, users: [...users], subscribers: [...subscribers.keys()], camera: camera && camera.pc && camera.pc.connectionState, screen: screen && screen.pc && screen.pc.connectionState });
  connect();
})();
