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

module.exports = { uploadToChat, ChatError };
