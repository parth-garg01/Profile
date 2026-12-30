// Security release gate. Exits 1 if a required check fails.
//   node scripts/check-security.mjs                      checks dist/ (runs in the Netlify build)
//   node scripts/check-security.mjs https://parth01.xyz  checks a deployed site
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolveTxt } from 'node:dns/promises';
import { connect } from 'node:tls';

const DOMAIN = 'parth01.xyz';
const HTML = ['index.html', '404.html'];
let failed = 0;
let pending = 0;

function report(name, ok, detail = '') {
  const label = ok === null ? 'PENDING' : ok ? 'PASS' : 'FAIL';
  if (ok === false) failed++;
  if (ok === null) pending++;
  console.log(`${label.padEnd(8)}${name}${detail ? `  (${detail})` : ''}`);
}

// `get` returns a header value by lower-case name.
function checkHeaders(where, get) {
  const h = (name) => get(name) ?? '';
  const csp = Object.fromEntries(
    h('content-security-policy').split(';').map((d) => d.trim().split(/\s+/)).filter(([k]) => k).map(([k, ...v]) => [k, v]),
  );
  const script = csp['script-src'] ?? csp['default-src'];
  const maxAge = Number(/max-age=(\d+)/.exec(h('strict-transport-security'))?.[1] ?? 0);

  report(`${where}: HSTS`, maxAge >= 31536000, h('strict-transport-security') || 'missing');
  report(
    `${where}: CSP`,
    Boolean(script) && !script.some((v) => ["'unsafe-inline'", "'unsafe-eval'", '*', 'https:', 'http:', 'data:'].includes(v)),
    script ? `script-src ${script.join(' ')}` : 'missing',
  );
  report(`${where}: clickjacking`, csp['frame-ancestors']?.join() === "'none'" && h('x-frame-options').toUpperCase() === 'DENY', h('x-frame-options') || 'missing');
  report(`${where}: nosniff`, h('x-content-type-options').toLowerCase() === 'nosniff', h('x-content-type-options') || 'missing');
  report(
    `${where}: Referrer-Policy`,
    ['strict-origin-when-cross-origin', 'strict-origin', 'same-origin', 'no-referrer'].includes(h('referrer-policy')),
    h('referrer-policy') || 'missing',
  );
  report(`${where}: Permissions-Policy`, ['camera=()', 'microphone=()', 'geolocation=()'].every((p) => h('permissions-policy').includes(p)), h('permissions-policy') || 'missing');
}

function checkBuild() {
  // Read the headers under the "/*" rule of the Netlify _headers file.
  const headers = {};
  let inAll = false;
  for (const line of existsSync('dist/_headers') ? readFileSync('dist/_headers', 'utf8').split('\n') : []) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) inAll = line.trim() === '/*';
    else if (inAll) headers[line.slice(0, line.indexOf(':')).trim().toLowerCase()] = line.slice(line.indexOf(':') + 1).trim();
  }
  checkHeaders('_headers', (name) => headers[name]);

  for (const file of HTML) {
    const html = existsSync(`dist/${file}`) ? readFileSync(`dist/${file}`, 'utf8') : '';
    report(`${file}: built`, Boolean(html));
    report(`${file}: no inline script or style`, !/<script(?![^>]*\ssrc=)[^>]*>|<style|\sstyle=|\son\w+=/i.test(html), 'the CSP would block it');
  }
  const catchAll = [existsSync('dist/_redirects') && readFileSync('dist/_redirects', 'utf8'), readFileSync('netlify.toml', 'utf8')]
    .some((text) => text && /^\s*(from\s*=\s*"\/\*"|\/\*\s)/m.test(text));
  report('no catch-all redirect', !catchAll);
  const files = readdirSync('dist', { recursive: true }).map(String);
  const exposed = files.filter((f) => /(^|\/)(\.env|\.git)|\.(map|sql|bak|pem|key)$/.test(f));
  report('no private files or source maps in dist', exposed.length === 0, exposed.join(', '));
}

function handshake(host, options) {
  return new Promise((resolve) => {
    const socket = connect({ host, port: 443, servername: host, timeout: 10000, ...options }, () => {
      resolve({ protocol: socket.getProtocol(), cert: socket.getPeerCertificate() });
      socket.end();
    });
    socket.on('error', (error) => resolve({ error }));
    socket.on('timeout', () => { resolve({ error: new Error('timeout') }); socket.destroy(); });
  });
}

async function checkTls(host) {
  const { protocol, cert, error } = await handshake(host, {});
  report('TLS: trusted certificate', !error, error?.message ?? `${cert.issuer.O}, ${protocol}`);
  if (!error) {
    const days = Math.floor((new Date(cert.valid_to) - Date.now()) / 86400000);
    report('TLS: expiry', days > 21, `${days} days left`);
  }
  for (const version of ['TLSv1', 'TLSv1.1']) {
    const old = await handshake(host, { minVersion: version, maxVersion: version, ciphers: 'DEFAULT@SECLEVEL=0', rejectUnauthorized: false });
    // Only an alert from the server proves a refusal. Any other error means the test did not run.
    const refused = /ALERT/i.test(`${old.error?.code} ${old.error?.message}`);
    report(`TLS: ${version} refused`, old.error ? refused || null : false, old.error ? old.error.code ?? old.error.message : 'accepted');
  }
}

async function txt(name) {
  try {
    return (await resolveTxt(name)).map((parts) => parts.join(''));
  } catch (error) {
    if (['ENODATA', 'ENOTFOUND'].includes(error.code)) return [];
    throw error;
  }
}

async function checkEmailDns() {
  const spf = (await txt(DOMAIN)).filter((r) => /^v=spf1/i.test(r));
  report('SPF: one record ending in -all', spf.length === 1 && /\s-all$/.test(spf[0].trim()), spf.join(' | ') || 'missing');
  const dmarc = (await txt(`_dmarc.${DOMAIN}`)).filter((r) => /^v=DMARC1/i.test(r));
  report('DMARC: quarantine or reject', dmarc.length === 1 && /;\s*p=(quarantine|reject)/i.test(dmarc[0]), dmarc.join(' | ') || 'missing');
}

async function checkSite(base) {
  const get = (path) => fetch(new URL(path, base), { redirect: 'manual' });
  const missing = `/missing-${Date.now()}`;
  for (const [path, status] of [['/', 200], ['/favicon.svg', 200], [missing, 404]]) {
    const res = await get(path);
    const where = path === missing ? '/<unknown>' : path;
    report(`${where}: status ${status}`, res.status === status, String(res.status));
    checkHeaders(where, (name) => res.headers.get(name));
  }
  for (const path of ['/.env', '/.git/config', '/.git/HEAD', '/backup.zip', '/package.json']) {
    const { status } = await get(path);
    report(`${path}: not served`, [403, 404, 410].includes(status), String(status));
  }
  if (base.protocol !== 'https:') return report('HTTPS redirect, TLS and email DNS', null, 'local server');

  const plain = await fetch(`http://${base.host}/`, { redirect: 'manual' });
  report('HTTP redirects to HTTPS', [301, 308].includes(plain.status) && (plain.headers.get('location') ?? '').startsWith('https://'), `${plain.status} ${plain.headers.get('location')}`);
  await checkTls(base.hostname);
  if (base.hostname === DOMAIN) await checkEmailDns();
  else report('SPF and DMARC', null, `only checked on ${DOMAIN}`);
}

const target = process.argv[2];
if (target) await checkSite(new URL(target));
else checkBuild();

console.log(`\n${failed} failed, ${pending} pending`);
process.exit(failed ? 1 : 0);
