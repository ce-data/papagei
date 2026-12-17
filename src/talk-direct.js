// Nextcloud Talk without its web page, main-process part: Talk's HTTP API (OCS) for joining and leaving the
// room and the call as a guest. The media and signalling part runs in a hidden page (direct/client.js).
// All requests go through the call's browser session, whose cookie identifies the guest to Nextcloud.
'use strict';

// call flags of Talk: in call, with audio, with video
const IN_CALL = 1;
const WITH_VIDEO = 4;

// "https://cloud.example.com/index.php/call/abc123#x" -> { base: "https://cloud.example.com", token: "abc123" }
function parseCallUrl(raw) {
  let url;
  try {
    url = new URL(String(raw).trim());
  } catch {
    return null;
  }
  const m = /^(.*?)(?:\/index\.php)?\/call\/([^/?#]+)/.exec(url.pathname);
  return m && /^https?:$/.test(url.protocol) ? { base: url.origin + m[1], token: decodeURIComponent(m[2]), host: url.host } : null;
}

class TalkError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code; // password | notFound | lobby | unsupported | failed
  }
}

class TalkApi {
  constructor(ses, { base, token }) {
    this.ses = ses;
    this.base = base;
    this.token = token;
    this.joinedRoom = false;
    this.joinedCall = false;
  }

  async ocs(method, pathname, body, timeoutMs = 12000) {
    const res = await this.ses.fetch(`${this.base}/ocs/v2.php/apps/spreed/api/${pathname}`, {
      method,
      headers: { 'OCS-APIRequest': 'true', Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    let data = null;
    try {
      data = (await res.json()).ocs.data;
    } catch {}
    return { status: res.status, data };
  }

  // Enters the room as a guest. Throws TalkError('password') when the room wants a (different) password.
  async joinRoom(password, botName) {
    const token = encodeURIComponent(this.token);
    const res = await this.ocs('POST', `v4/room/${token}/participants/active`, { password: password || '', force: true });
    if (res.status === 403) throw new TalkError('password');
    if (res.status === 404) throw new TalkError('notFound');
    if (res.status !== 200 || !res.data || !res.data.sessionId) throw new TalkError('failed', `joining the room failed (${res.status})`);
    this.joinedRoom = true;
    this.talkSessionId = res.data.sessionId;
    // lobby: only moderators (owner, moderator, guest moderator) may enter the call
    if (res.data.lobbyState === 1 && ![1, 2, 6].includes(res.data.participantType)) throw new TalkError('lobby');
    await this.ocs('POST', `v1/guest/${token}/name`, { displayName: botName }).catch(() => {});

    const settings = await this.ocs('GET', `v3/signaling/settings?token=${token}`);
    const s = settings.data;
    if (settings.status !== 200 || !s) throw new TalkError('failed', `signalling settings failed (${settings.status})`);
    // without the high-performance backend Talk connects the participants to each other directly, with a
    // different signalling method; and rooms of other servers (federation) need a second login
    if (s.signalingMode === 'internal' || !s.server) throw new TalkError('unsupported', 'no high-performance backend');
    if (s.federation && s.federation.server) throw new TalkError('unsupported', 'federated room');
    let url = String(s.server).replace(/^http/, 'ws');
    if (!url.endsWith('/')) url += '/';
    return {
      url: url + 'spreed',
      backendUrl: `${this.base}/ocs/v2.php/apps/spreed/api/v3/signaling/backend`,
      hello: s.helloAuthParams || {},
      token: this.token,
      talkSessionId: this.talkSessionId,
      iceServers: [...(s.stunservers || []), ...(s.turnservers || [])].filter((x) => x && x.urls),
    };
  }

  // silent: the bot starting a call must not ring everybody
  async joinCall() {
    const res = await this.ocs('POST', `v4/call/${encodeURIComponent(this.token)}`, { flags: IN_CALL | WITH_VIDEO, silent: true });
    if (res.status !== 200) throw new TalkError('failed', `joining the call failed (${res.status})`);
    this.joinedCall = true;
  }

  // names of the participants, for sessions whose name the signalling server did not send
  async participants() {
    const res = await this.ocs('GET', `v4/room/${encodeURIComponent(this.token)}/participants?includeStatus=false`);
    return Array.isArray(res.data) ? res.data.map((p) => ({ sessionIds: p.sessionIds || [], displayName: p.displayName || '', inCall: !!p.inCall })) : [];
  }

  // Leaves call and room at once, so nobody sees a frozen participant waiting for the server's timeout.
  async leave() {
    const token = encodeURIComponent(this.token);
    if (this.joinedCall) await this.ocs('DELETE', `v4/call/${token}`, null, 4000).catch(() => {});
    if (this.joinedRoom) await this.ocs('DELETE', `v4/room/${token}/participants/active`, null, 4000).catch(() => {});
    this.joinedCall = this.joinedRoom = false;
  }
}

module.exports = { TalkApi, TalkError, parseCallUrl };
