// Web Push uten ekstra avhengigheter: kryptering etter RFC 8291 (aes128gcm)
// og VAPID-signering etter RFC 8292, med Node sin innebygde crypto. Brukes
// til å sende varsler til telefonen (også når appen er lukket).
const crypto = require('crypto');
const https = require('https');

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s), 'base64url');

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

// Lager et nytt VAPID-nøkkelpar (lagres i databasen, se db.getSetting).
function generateVapidKeys() {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  return {
    publicKey: b64u(Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)])),
    privateKey: jwk.d,
  };
}

function vapidPrivateKeyObject(vapid) {
  const pub = fromB64u(vapid.publicKey);
  return crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: vapid.privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: 'jwk',
  });
}

// JWT (ES256) som beviser for push-tjenesten at varselet kommer fra oss.
function vapidAuthHeader(endpoint, vapid, subject) {
  const aud = new URL(endpoint).origin;
  const header = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
  const unsigned = `${header}.${claims}`;
  const sig = crypto.sign('sha256', Buffer.from(unsigned), {
    key: vapidPrivateKeyObject(vapid),
    dsaEncoding: 'ieee-p1363',
  });
  return `vapid t=${unsigned}.${b64u(sig)}, k=${vapid.publicKey}`;
}

// Krypterer innholdet for én bestemt mottaker (nettleserens p256dh + auth).
// `local` og `salt` kan settes for testing; ellers lages de tilfeldig.
function encrypt(payload, keys, { local, salt } = {}) {
  const uaPublic = fromB64u(keys.p256dh);
  const authSecret = fromB64u(keys.auth);
  const ecdh = crypto.createECDH('prime256v1');
  if (local) ecdh.setPrivateKey(local);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  salt = salt || crypto.randomBytes(16);

  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]);
  const ikm = hmac(prkKey, keyInfo);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);

  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const plain = Buffer.concat([Buffer.from(payload), Buffer.from([2])]); // 0x02 = siste post
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);

  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

// Sender ett varsel. Svarer { ok, gone, status } - gone = abonnementet finnes
// ikke lenger (appen er slettet, varsler skrudd av osv.) og bør fjernes.
function send(subscription, payload, { vapid, subject, ttl = 3600, urgency = 'high' }) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(subscription.endpoint);
      if (url.protocol !== 'https:') throw new Error('bad');
    } catch (e) {
      return resolve({ ok: false, gone: true, status: 0 });
    }
    let body;
    try {
      body = encrypt(JSON.stringify(payload), subscription.keys || {});
    } catch (e) {
      return resolve({ ok: false, gone: true, status: 0 });
    }
    const req = https.request(
      {
        method: 'POST',
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'aes128gcm',
          'Content-Length': body.length,
          TTL: String(ttl),
          Urgency: urgency,
          Authorization: vapidAuthHeader(subscription.endpoint, vapid, subject),
        },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => {
          if (text.length < 500) text += c;
        });
        res.on('end', () => {
          const status = res.statusCode;
          const ok = status >= 200 && status < 300;
          if (!ok) console.log(`Push feilet (${status}) mot ${url.hostname}: ${text.slice(0, 200)}`);
          resolve({ ok, gone: status === 404 || status === 410, status });
        });
      }
    );
    req.on('error', (e) => {
      console.log(`Push feilet mot ${url.hostname}: ${e.message}`);
      resolve({ ok: false, gone: false, status: 0 });
    });
    req.setTimeout(15000, () => req.destroy(new Error('tidsavbrudd')));
    req.end(body);
  });
}

module.exports = { generateVapidKeys, vapidAuthHeader, encrypt, send };
