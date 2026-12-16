// Puts a file into the chat of a Talk room. Talk has no upload for guests: a file in a chat is a file of a
// Nextcloud account that is shared with the room. So this needs an account (user name + app password) that is
// a member of the conversation: upload into the account's Talk folder (WebDAV), then share it with the room.
'use strict';

class ChatError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code; // login | share | failed
  }
}

async function request(base, auth, method, pathname, { body, headers } = {}) {
  return fetch(base + pathname, {
    method,
    headers: { Authorization: auth, 'OCS-APIRequest': 'true', Accept: 'application/json', ...headers },
    body,
    redirect: 'error', // never carry the login to another address
    signal: AbortSignal.timeout(20000),
  });
}

async function ocsData(res) {
  try {
    return (await res.json()).ocs.data;
  } catch {
    return null;
  }
}

// base: "https://cloud.example.com", token: room token, name: file name, content: text of the file
async function uploadToChat({ base, token, user, password, name, content }) {
  const auth = 'Basic ' + Buffer.from(`${user}:${password}`, 'utf8').toString('base64');

  // the user id can differ from the login name (e-mail address, LDAP)
  const me = await request(base, auth, 'GET', '/ocs/v2.php/cloud/user');
  if (me.status === 401 || me.status === 403) throw new ChatError('login');
  const uid = ((await ocsData(me)) || {}).id;
  if (me.status !== 200 || !uid) throw new ChatError('failed', `account lookup failed (${me.status})`);

  // Talk's folder for attachments, "/Talk" unless the user chose another one
  const caps = await ocsData(await request(base, auth, 'GET', '/ocs/v2.php/cloud/capabilities'));
  let folder = '/Talk';
  try {
    folder = caps.capabilities.spreed.config.attachments.folder || folder;
  } catch {}
  folder = '/' + String(folder).replace(/^\/+|\/+$/g, '');

  const dav = `/remote.php/dav/files/${encodeURIComponent(uid)}`;
  const davPath = (p) => p.split('/').map(encodeURIComponent).join('/');
  const mk = await request(base, auth, 'MKCOL', dav + davPath(folder));
  if (![201, 405].includes(mk.status)) throw new ChatError('failed', `creating the folder ${folder} failed (${mk.status})`);
  const filePath = `${folder}/${name}`;
  const put = await request(base, auth, 'PUT', dav + davPath(filePath), { body: content, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  if (![201, 204].includes(put.status)) throw new ChatError('failed', `upload failed (${put.status})`);

  // share type 10 = Talk conversation; this is what posts the file into the chat
  const share = await request(base, auth, 'POST', '/ocs/v2.php/apps/files_sharing/api/v1/shares', {
    body: JSON.stringify({ shareType: 10, shareWith: token, path: filePath }),
    headers: { 'Content-Type': 'application/json' },
  });
  if (share.status !== 200) throw new ChatError('share', `sharing failed (${share.status})`);
  return filePath;
}

// Nextcloud's login flow (v2): the user confirms the sign-in in their own browser, Nextcloud then hands out an
// app password for this program. Nobody has to create or type one.
// start() returns the address to open; wait() resolves with { server, user, password } or null when cancelled.
async function startLogin(server) {
  const base = new URL(server);
  if (base.protocol !== 'https:') throw new Error('https required');
  const root = base.origin + base.pathname.replace(/\/+$/, '');
  const res = await fetch(root + '/index.php/login/v2', { method: 'POST', headers: { 'User-Agent': 'Papagei', Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (res.status !== 200) throw new Error(`no Nextcloud sign-in at this address (${res.status})`);
  const data = await res.json();
  const login = new URL(data.login);
  const endpoint = new URL(data.poll.endpoint);
  // both addresses come from the server's answer: they must stay on that server
  if (login.protocol !== 'https:' || endpoint.protocol !== 'https:' || login.host !== base.host || endpoint.host !== base.host) throw new Error('unexpected sign-in address');
  let cancelled = false;
  const wait = async () => {
    const until = Date.now() + 15 * 60 * 1000;
    while (!cancelled && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 2000));
      if (cancelled) break;
      let poll;
      try {
        poll = await fetch(endpoint, { method: 'POST', headers: { 'User-Agent': 'Papagei', 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: 'token=' + encodeURIComponent(data.poll.token), redirect: 'error', signal: AbortSignal.timeout(15000) });
      } catch {
        continue; // a network hiccup: keep waiting
      }
      if (poll.status !== 200) continue; // 404 = not confirmed yet
      const done = await poll.json();
      if (!done.loginName || !done.appPassword || new URL(done.server).host !== base.host) throw new Error('unexpected answer of the sign-in');
      return { server: String(done.server).replace(/\/+$/, ''), user: done.loginName, password: done.appPassword };
    }
    return null;
  };
  return { url: login.href, wait, cancel: () => (cancelled = true) };
}

module.exports = { uploadToChat, startLogin, ChatError };
