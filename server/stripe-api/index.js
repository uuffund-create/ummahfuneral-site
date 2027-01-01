// UUFFUNDS payments server
// ------------------------------------------------------------------
// The one small piece that has to run on a server, because it uses the
// Stripe SECRET key. It runs on Google Cloud (Cloud Run functions) inside
// the Firebase project "united-ummah-funeral-funds".
//
// What it does
//   POST /donate      anyone       starts a donation and returns its client secret
//   POST /card        contributor  saves a card for equal shares; when joining they can
//                                  add optional donations, one to the funeral fund (we
//                                  suggest $10) and one to support the platform, charged
//                                  once with the same card. Joining also sends how many
//                                  people are on their account (householdSize) and the
//                                  name and relationship of each person they add
//                                  (householdMembers)
//   POST /card/done   contributor  after Stripe confirms: makes it the main card
//   GET  /card        contributor  saved card, unpaid funeral shares and credit
//   POST /share/pay   contributor  pay an unpaid funeral share (returns its client secret)
//   POST /share/done  contributor  after Stripe confirms the late payment
//   GET  /admin/cards admin only   saved card and credit for every contributor
//   POST /admin/charge-shares      admin only: charges a funeral's equal share (plus
//                                  Stripe's fee) to every listed contributor's saved card,
//                                  covers declined cards by splitting them among the
//                                  others, and emails the people whose card was declined.
//                                  The cost is split per PERSON: when joining, a contributor
//                                  says how many people are in their household (saved on
//                                  their Stripe customer), and their account pays one equal
//                                  share for each person on it (5 people = 5 shares)
//   GET  /admin/owed  admin only   unpaid shares and their reminder emails
//   POST /admin/test-email         admin only: sends a test email to the admin
//   POST /admin/run-reminders      admin only: sends any reminder emails that are due now
//   POST /tasks/reminders          Google Cloud Scheduler only (every 15 minutes): same
//   POST /report                   anyone: a death report or a funeral home invoice, emailed
//                                  straight to the fund's inbox with any documents attached
//   POST /account     contributor  My Account > Edit my details: change their phone number,
//                                  date of birth and the people on their account (add or
//                                  remove someone, or change a relationship). Names can't
//                                  be changed once saved. Each change is added, with its
//                                  date, to the "changes" list on their record
//   GET  /admin/workers            admin only: the workers' log-ins
//   POST /admin/workers            admin only: makes a log-in for a worker
//   POST /admin/workers/password   admin only: gives a worker's log-in a new password
//   POST /admin/workers/remove     admin only: removes a worker's log-in
//   GET  /worker/overview          worker: the names on each account and the totals, nothing else
//   POST /admin/remove-member      admin only: takes one person off a contributor's account
//                                  (also added to their "changes" list, as done by the fund)
//
// What the site's terms promise when a card is declined (and what this does):
//   - the share is reassigned right away across the other contributors, so the
//     funeral is paid in full;
//   - the person still owes it and is emailed right away, then reminded at 8, 16,
//     24 and 32 hours; after 32 hours it is written off (no more reminders);
//   - if they pay after the others covered it, it counts as credit toward their
//     next equal share (it is not refunded).
//
// Card numbers never reach this server. The browser sends them straight to
// Stripe, and Stripe gives us back only the brand and the last 4 digits.
//
// Settings (Cloud Run > stripe-api > Variables & Secrets):
//   STRIPE_SECRET_KEY_LIVE   sk_live_... or rk_live_...
//   STRIPE_SECRET_KEY_TEST   sk_test_... or rk_test_...
//   RESEND_API_KEY           re_...  (resend.com; sends the reminder emails)
// Every request says which Stripe mode to use with ?mode=live or ?mode=test.
//
// Where things are recorded: payments, and the people on each account, only in
// Stripe (metadata), so there is no second database to keep in step. Credit is
// worked out from the payments themselves, so it can never be counted twice.
// A contributor's own details (name, phone, date of birth) are in Firestore, where
// the site saved them at sign-up; edits to them, and the dated list of every change
// to the account, are written there by this server (see "contributor records").

const crypto = require('node:crypto');

const PROJECT_ID = 'united-ummah-funeral-funds';
const ADMIN_EMAIL = 'uuffund@gmail.com';
const SITE_URL = 'https://ummahfuneral.org';
const OLD_JOIN_DONATION_CENTS = 1000; // pages from before the donation became optional always showed $10
const DONATION_MIN_CENTS = 100; // $1
const DONATION_MAX_CENTS = 1000000; // $10,000
const ALLOWED_ORIGINS = ['https://ummahfuneral.org', 'https://www.ummahfuneral.org'];
// Stripe's US card price (2.9% + 30c). Each funeral share includes it, so the
// fund receives the full share. Whole cents only, rounded up.
const FEE_FIXED_CENTS = 30;
const FEE_KEEP_PER_THOUSAND = 971; // 1000 - 29 (2.9%)
const withFee = (shareCents) => Math.ceil(((shareCents + FEE_FIXED_CENTS) * 1000) / FEE_KEEP_PER_THOUSAND);
const MAX_SHARE_CENTS = 500000; // $5,000 per person, as a safety limit
const MIN_NET_CENTS = 18; // withFee(18) = 50c, the smallest card charge Stripe allows
// People on one account: the contributor plus up to 19 people in their household.
// Keep the same as MAX_PEOPLE in index.html and admin.html.
const MAX_PEOPLE = 20;
// How a household member is related to the contributor (the join form's menu).
// Keep the same as RELATIONSHIPS in index.html and admin.html.
const RELATIONSHIPS = ['spouse', 'son', 'daughter', 'father', 'mother', 'brother', 'sister', 'grandparent', 'grandchild', 'in_law', 'other'];
const DAY = 86400;
const HOUR = 3600;
// The same funeral name charged again within 30 days is the same funeral:
// anyone already charged for it is skipped, so nobody pays twice.
const SAME_CASE_SECONDS = 30 * DAY;
// Reminder emails, in hours after the declined charge (the first goes right away).
const REMINDER_HOURS = [0, 8, 16, 24, 32];
const WRITE_OFF_SECONDS = 32 * HOUR;
const SHOW_OWED_SECONDS = 30 * DAY; // unpaid shares stay payable in My Account for 30 days
const OWED_STATUSES = ['requires_payment_method', 'requires_action', 'requires_confirmation'];

// Email (resend.com). The domain ummahfuneral.org must be verified in Resend.
const EMAIL_FROM = process.env.EMAIL_FROM || 'UUFFUNDS <reminders@ummahfuneral.org>';
const EMAIL_REPLY_TO = ADMIN_EMAIL;

// Cloud Scheduler calls POST /tasks/reminders with a token signed by Google for
// this project's default service account. Nobody else can make that token.
const SERVICE_URL = 'https://stripe-api-783984253394.us-central1.run.app';
const TASKS_SERVICE_ACCOUNT = process.env.TASKS_SERVICE_ACCOUNT || '783984253394-compute@developer.gserviceaccount.com';

const DESTINATIONS = {
  funeral: 'Funeral fund',
  platform: 'Platform support',
  split: 'Split between both'
};

// ---- small helpers ---------------------------------------------------

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  err.expose = true;
  return err;
}

const cleanText = (value, max) =>
  String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

function cleanEmail(value) {
  const email = cleanText(value, 254).toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
const cents = (value) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
};
const sum = (list) => list.reduce((a, b) => a + b, 0);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const money = (c) => `$${(c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

async function inBatches(items, size, fn) {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(fn));
  }
}

function modeOf(req) {
  const mode = (req.query && req.query.mode) || (req.body && req.body.mode);
  if (mode === 'live' || mode === 'test') return mode;
  throw httpError(400, 'Missing payment mode.');
}

// Very small per-instance rate limit, to slow down anyone trying to test
// stolen cards through the donation form. Stripe Radar is the main defense.
const hits = new Map();
function tooMany(key, limit, windowMs) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 5000) {
    for (const [k, times] of hits) if (!times.some((t) => now - t < windowMs)) hits.delete(k);
  }
  return recent.length > limit;
}

const clientIp = (req) =>
  String((req.get && req.get('x-forwarded-for')) || req.ip || 'unknown').split(',')[0].trim();

// ---- Stripe (plain HTTPS calls, no extra packages) --------------------

function formEncode(value, prefix, out) {
  out = out || [];
  if (value === undefined || value === null) return out;
  if (Array.isArray(value)) {
    value.forEach((item, i) => formEncode(item, `${prefix}[${i}]`, out));
  } else if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) formEncode(v, prefix ? `${prefix}[${k}]` : k, out);
  } else {
    out.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(String(value))}`);
  }
  return out;
}

const keyLooksRight = (mode, key) => (mode === 'live' ? /^(sk|rk)_live_/.test(key) : /^(sk|rk)_test_/.test(key));
const rawKey = (mode) => String((mode === 'live' ? process.env.STRIPE_SECRET_KEY_LIVE : process.env.STRIPE_SECRET_KEY_TEST) || '').trim();
const modeReady = (mode) => keyLooksRight(mode, rawKey(mode));

function secretKey(mode) {
  const key = rawKey(mode);
  if (!keyLooksRight(mode, key)) {
    throw httpError(503, mode === 'live' ? 'Card payments are not switched on yet.' : 'Test payments are not set up.');
  }
  return key;
}

async function stripe(mode, method, path, params, idempotencyKey) {
  const key = secretKey(mode);
  const query = params ? formEncode(params).join('&') : '';
  let url = `https://api.stripe.com/v1${path}`;
  const init = { method, headers: { Authorization: `Bearer ${key}` } };
  if (method === 'GET') {
    if (query) url += `?${query}`;
  } else {
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = query;
    if (idempotencyKey) init.headers['Idempotency-Key'] = idempotencyKey;
  }
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Stripe ${method} ${path} failed: ${(data.error && data.error.message) || res.status}`);
    err.status = 502;
    err.stripeError = data.error || {};
    throw err;
  }
  return data;
}

const isIdempotencyClash = (err) => !!(err && err.stripeError && err.stripeError.type === 'idempotency_error');

// Every payment of one Stripe customer, newest first (up to 500).
async function customerIntents(mode, customerId) {
  const out = [];
  let startingAfter;
  for (let page = 0; page < 5; page += 1) {
    const list = await stripe(mode, 'GET', '/payment_intents', { customer: customerId, limit: 100, starting_after: startingAfter });
    out.push(...list.data);
    if (!list.has_more || !list.data.length) break;
    startingAfter = list.data[list.data.length - 1].id;
  }
  return out;
}

// Stripe Search (a minute or so behind, which is fine for reminders and lists).
async function searchIntents(mode, query, expand) {
  const out = [];
  let page;
  for (let i = 0; i < 10; i += 1) {
    const res = await stripe(mode, 'GET', '/payment_intents/search', { query, limit: 100, page, expand });
    out.push(...res.data);
    if (!res.has_more || !res.next_page) break;
    page = res.next_page;
  }
  return out;
}

// ---- Google-signed tokens (Firebase log-ins and Cloud Scheduler) ------

const FIREBASE_CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const GOOGLE_OIDC_CERTS_URL = 'https://www.googleapis.com/oauth2/v1/certs';
const certCaches = {};

async function googleCerts(url, force) {
  const cache = certCaches[url];
  if (!force && cache && Date.now() < cache.expires) return cache.certs;
  const res = await fetch(url);
  if (!res.ok) throw httpError(503, 'Could not check your log-in. Please try again.');
  const certs = await res.json();
  const maxAge = /max-age=(\d+)/.exec((res.headers && res.headers.get && res.headers.get('cache-control')) || '');
  certCaches[url] = { certs, expires: Date.now() + (maxAge ? Number(maxAge[1]) : 3600) * 1000 };
  return certs;
}

const fromB64url = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

// Checks the signature, the expiry and the issue time. Returns the claims.
async function verifyGoogleJwt(token, certsUrl, bad) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw bad();
  let header;
  let claims;
  try {
    header = JSON.parse(fromB64url(parts[0]).toString('utf8'));
    claims = JSON.parse(fromB64url(parts[1]).toString('utf8'));
  } catch (_) {
    throw bad();
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw bad();
  let certs = await googleCerts(certsUrl, false);
  if (!certs[header.kid]) certs = await googleCerts(certsUrl, true);
  const pem = certs[header.kid];
  if (!pem) throw bad();
  let publicKey;
  try {
    publicKey = new crypto.X509Certificate(pem).publicKey;
  } catch (_) {
    throw bad();
  }
  const signedPart = Buffer.from(`${parts[0]}.${parts[1]}`);
  if (!crypto.verify('RSA-SHA256', signedPart, publicKey, fromB64url(parts[2]))) throw bad();
  const now = nowSeconds();
  const skew = 300;
  if (!(typeof claims.exp === 'number' && claims.exp > now)) throw bad();
  if (!(typeof claims.iat === 'number' && claims.iat <= now + skew)) throw bad();
  return claims;
}

async function verifyIdToken(token) {
  const bad = () => httpError(401, 'Please log in again.');
  const claims = await verifyGoogleJwt(token, FIREBASE_CERTS_URL, bad);
  const now = nowSeconds();
  if (claims.aud !== PROJECT_ID) throw bad();
  if (claims.iss !== `https://securetoken.google.com/${PROJECT_ID}`) throw bad();
  if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 128) throw bad();
  if (claims.auth_time !== undefined && !(claims.auth_time <= now + 300)) throw bad();
  return {
    uid: claims.sub,
    email: String(claims.email || '').toLowerCase(),
    emailVerified: claims.email_verified === true
  };
}

const bearerOf = (req) => {
  const match = /^Bearer\s+(.+)$/i.exec(String((req.get && req.get('authorization')) || ''));
  return match ? match[1].trim() : '';
};

async function requireUser(req) {
  const token = bearerOf(req);
  if (!token) throw httpError(401, 'Please log in first.');
  const user = await verifyIdToken(token);
  if (!user.email) throw httpError(401, 'Please log in again.');
  return user;
}

async function requireAdmin(req) {
  const user = await requireUser(req);
  if (user.email !== ADMIN_EMAIL || !user.emailVerified) throw httpError(403, 'For the fund administrator only.');
  return user;
}

// Only Google Cloud Scheduler, using this project's service account.
async function requireScheduler(req) {
  const bad = () => httpError(401, 'Not allowed.');
  const token = bearerOf(req);
  if (!token) throw bad();
  const claims = await verifyGoogleJwt(token, GOOGLE_OIDC_CERTS_URL, bad);
  if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') throw bad();
  if (claims.aud !== SERVICE_URL && claims.aud !== `${SERVICE_URL}/tasks/reminders`) throw bad();
  if (claims.email !== TASKS_SERVICE_ACCOUNT || claims.email_verified === false) throw bad();
}

// ---- contributors in Stripe ------------------------------------------
// One Stripe customer per contributor, matched by their Firebase login id
// (metadata.firebaseUID), never by email alone.

async function findCustomer(mode, user, expandCard) {
  const list = await stripe(mode, 'GET', '/customers', {
    email: user.email,
    limit: 100,
    expand: expandCard ? ['data.invoice_settings.default_payment_method'] : undefined
  });
  return list.data.find((c) => c.metadata && c.metadata.firebaseUID === user.uid) || null;
}

// How many people a contributor's account pays for: they chose it when joining
// (the contributor plus their household), and can change it in My Account (POST
// /account). It is kept on their Stripe customer as metadata.householdSize, 1 to 20;
// missing means 1. You can also change it by hand in the Stripe dashboard (Customers >
// the person > Metadata), but then it is not in their history of changes.
function peopleOn(customer) {
  const n = Number(customer && customer.metadata && customer.metadata.householdSize);
  return Number.isInteger(n) && n >= 1 && n <= MAX_PEOPLE ? n : 1;
}

// The number of people sent when joining: 1 to 20, or null when not sent.
function householdSizeFrom(value) {
  if (value === undefined || value === null) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PEOPLE) {
    throw httpError(400, `Please choose 1 to ${MAX_PEOPLE} people for your account.`);
  }
  return n;
}

// The name and relationship of each person they add, sent when joining: one for
// each person after the contributor (person 2, 3, ...). Kept on their Stripe
// customer as metadata.member2, member3, ..., each like
// {"name":"Fatima Siddiqui","relationship":"spouse"}, so the admin page can show
// who is covered. Null when not sent (a page from before names were asked for).
const MEMBERS_ERROR = 'Please give the name and relationship of each person you add.';
function householdMembersFrom(value, householdSize) {
  if (value === undefined || value === null) return null;
  const want = (householdSize || 1) - 1;
  if (!Array.isArray(value) || value.length !== want) throw httpError(400, MEMBERS_ERROR);
  return value.map((m) => {
    const name = cleanText(m && m.name, 100);
    const relationship = String((m && m.relationship) || '');
    if (!name || !RELATIONSHIPS.includes(relationship)) throw httpError(400, MEMBERS_ERROR);
    return { name, relationship };
  });
}

// The people on an account after the contributor: [{ name, relationship }] for
// person 2, 3, ...; '' where nothing was saved (accounts from before names were
// asked for). People added later in My Account also have since (when they were
// added), and anyone whose name or relationship was changed later has edited (when),
// both in seconds since 1970; the pages show these dates next to the names. Names
// are tidied (extra spaces), the same way the pages send them, so a name typed by
// hand in the Stripe dashboard still matches.
function membersOn(customer) {
  const meta = (customer && customer.metadata) || {};
  const list = [];
  for (let i = 2; i <= peopleOn(customer); i += 1) {
    let m = null;
    try { m = JSON.parse(meta[`member${i}`] || 'null'); } catch (_) { m = null; }
    const person = {
      name: m && typeof m.name === 'string' ? cleanText(m.name, 100) : '',
      relationship: m && RELATIONSHIPS.includes(m.relationship) ? m.relationship : ''
    };
    if (m && Number.isInteger(m.since) && m.since > 0) person.since = m.since;
    if (m && Number.isInteger(m.edited) && m.edited > 0) person.edited = m.edited;
    list.push(person);
  }
  return list;
}

function memberMetadata(members) {
  const meta = {};
  members.forEach((m, i) => {
    const saved = { name: m.name, relationship: m.relationship };
    if (m.since) saved.since = m.since;
    if (m.edited) saved.edited = m.edited;
    meta[`member${i + 2}`] = JSON.stringify(saved);
  });
  return meta;
}

async function findOrCreateCustomer(mode, user, name, householdSize, members) {
  const found = await findCustomer(mode, user, false);
  // The number of people, and who they are, is saved here once, when they join. After
  // that it changes only through My Account's "Edit my details" (POST /account) or the
  // admin page (POST /admin/remove-member), which add each change to their history.
  const people = householdSize > 1
    ? Object.assign({ householdSize: String(householdSize) }, members && members.length ? memberMetadata(members) : {})
    : null;
  if (found) {
    const update = {};
    const had = found.metadata || {};
    if (name && !found.name) update.name = name;
    if (people && !had.householdSize) update.metadata = people;
    // The card step tried again after a page that saved only the number: add the names.
    else if (members && members.length && !had.member2 && Number(had.householdSize) === members.length + 1) {
      update.metadata = memberMetadata(members);
    }
    return Object.keys(update).length ? stripe(mode, 'POST', `/customers/${found.id}`, update) : found;
  }
  return stripe(mode, 'POST', '/customers', {
    email: user.email,
    name: name || undefined,
    metadata: Object.assign({ firebaseUID: user.uid, source: 'ummahfuneral.org' }, people || {})
  });
}

// Saves the people after the contributor on their Stripe customer (householdSize and
// member2, member3, ...; keys no longer used are emptied, which deletes them), and their
// new name if it changed. Makes the customer if they have none yet in this mode.
async function saveMembers(mode, user, customer, members, name) {
  const metadata = Object.assign({ householdSize: String(members.length + 1) }, memberMetadata(members));
  for (let i = members.length + 2; i <= MAX_PEOPLE; i += 1) metadata[`member${i}`] = '';
  if (customer) {
    return stripe(mode, 'POST', `/customers/${customer.id}`, name ? { name, metadata } : { metadata });
  }
  const filled = Object.fromEntries(Object.entries(metadata).filter(([, v]) => v !== ''));
  return stripe(mode, 'POST', '/customers', {
    email: user.email,
    name: name || undefined,
    metadata: Object.assign({ firebaseUID: user.uid, source: 'ummahfuneral.org' }, filled)
  });
}

// ---- contributor records in Firestore ---------------------------------
// The site keeps each contributor's details in Firestore (contributors/{uid}). Its
// security rules let people change only their own status there, so edits from My
// Account (name, phone number, date of birth) are saved by this server instead, with the
// project's own Google access: the default service account, which may write to Firestore
// (security rules apply only to the website, not to this). Every change, including the
// family members kept at Stripe, is added to the record's "changes" list with its date:
//   { at, by: 'self' | 'admin', type, ... }
//   type 'name' | 'phone' | 'dob':  from, to
//   type 'member_added' | 'member_removed':  person (their number), name, relationship, mode
//   type 'member_changed':  person, fromName, fromRelationship, name, relationship, mode
// mode ('live' or 'test') says which Stripe the family member change was made in.
// The person and the administrator can read the list (the rules let them read the
// record); only this server can write it (the rules let nobody else add it, or change
// it, from the website). The join date (joined, createdAt) is never changed here.
const FIRESTORE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const GOOGLE_TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const RECORDS_DOWN = 'Could not reach your account details just now. Please try again in a few minutes.';
const UID_OK = /^[A-Za-z0-9_-]{1,128}$/;
let googleToken = null; // { value, expires }

// An access token for this service's Google account (Cloud Run gives one to any code it runs).
async function googleAccessToken() {
  if (googleToken && Date.now() < googleToken.expires) return googleToken.value;
  let data = {};
  try {
    const res = await fetch(GOOGLE_TOKEN_URL, { headers: { 'Metadata-Flavor': 'Google' } });
    data = res.ok ? await res.json() : {};
  } catch (_) {
    data = {};
  }
  if (!data || !data.access_token) throw httpError(503, RECORDS_DOWN);
  const seconds = Number(data.expires_in) || 300;
  googleToken = { value: data.access_token, expires: Date.now() + Math.max(30, seconds - 120) * 1000 };
  return googleToken.value;
}

async function firestore(method, path, body) {
  const token = await googleAccessToken();
  let res;
  try {
    res = await fetch(`${FIRESTORE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
  } catch (_) {
    throw httpError(503, RECORDS_DOWN);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Firestore ${method} ${path} failed: ${(data.error && data.error.message) || res.status}`);
    err.status = res.status === 404 ? 404 : 502;
    err.firestore = (data.error && data.error.status) || ''; // FAILED_PRECONDITION: changed since it was read
    throw err;
  }
  return data;
}

// Firestore's REST API wraps every value with its type.
function fromValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue; // ISO text
  if ('mapValue' in v) return fieldsOf(v.mapValue.fields);
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromValue);
  return null;
}
const fieldsOf = (fields) => Object.fromEntries(Object.entries(fields || {}).map(([k, v]) => [k, fromValue(v)]));
function toValue(x) {
  if (x instanceof Date) return { timestampValue: x.toISOString() };
  if (typeof x === 'string') return { stringValue: x };
  if (typeof x === 'number') return Number.isInteger(x) ? { integerValue: String(x) } : { doubleValue: x };
  if (typeof x === 'boolean') return { booleanValue: x };
  if (x === null || x === undefined) return { nullValue: null };
  if (Array.isArray(x)) return { arrayValue: { values: x.map(toValue) } };
  return { mapValue: { fields: Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined).map(([k, v]) => [k, toValue(v)])) } };
}

const recordName = (uid) => `projects/${PROJECT_ID}/databases/(default)/documents/contributors/${uid}`;

// A contributor's record: { data, raw, updateTime }, or null when there is none. data has
// plain values (dates as ISO text); raw keeps Firestore's typed values, so the changes
// list can be written back exactly as it was (dates stay dates).
async function readRecord(uid) {
  if (!UID_OK.test(uid)) return null;
  try {
    const d = await firestore('GET', `/contributors/${uid}`);
    return { data: fieldsOf(d.fields), raw: d.fields || {}, updateTime: d.updateTime };
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

// Saves some fields of a record in one step: set (plain values), typed (values already in
// Firestore's typed form) and remove (fields to delete). Nothing else on the record is
// touched. With updateTime, only if nobody changed the record since it was read (otherwise
// err.firestore is FAILED_PRECONDITION). Returns the record's new updateTime.
async function writeRecord(uid, { updateTime, set = {}, typed = {}, remove = [] }) {
  const fields = Object.assign(Object.fromEntries(Object.entries(set).map(([k, v]) => [k, toValue(v)])), typed);
  const write = {
    update: { name: recordName(uid), fields },
    updateMask: { fieldPaths: [...Object.keys(fields), ...remove] },
    currentDocument: updateTime ? { updateTime } : { exists: true }
  };
  const res = await firestore('POST', ':commit', { writes: [write] });
  return (res.writeResults && res.writeResults[0] && res.writeResults[0].updateTime) || '';
}

// The changes list with new entries added: old entries exactly as stored, newest
// MAX_CHANGES kept (a record must stay well under Firestore's 1 MiB limit).
const MAX_CHANGES = 300;
function changesWith(raw, entries) {
  const old = (raw && raw.changes && raw.changes.arrayValue && raw.changes.arrayValue.values) || [];
  return { arrayValue: { values: [...old, ...entries.map(toValue)].slice(-MAX_CHANGES) } };
}

// The "changes" list as plain JSON for the pages, oldest first, with dates as ISO text.
const changesView = (list) => (Array.isArray(list) ? list : [])
  .filter((c) => c && typeof c === 'object' && typeof c.type === 'string')
  .map((c) => Object.assign({}, c, { at: c.at instanceof Date ? c.at.toISOString() : String(c.at || '') }));

const cardOf =(pm) => (pm && pm.card ? { brand: pm.card.brand, last4: pm.card.last4 } : null);
const BRANDS = { visa: 'Visa', mastercard: 'Mastercard', amex: 'American Express', discover: 'Discover', diners: 'Diners Club', jcb: 'JCB', unionpay: 'UnionPay' };
const cardLabel = (card) => (card ? `${BRANDS[card.brand] || 'Card'} ending ${card.last4}` : '');

// A card can be saved without being marked as the main one (for example if
// the page was closed right after paying). Fix that up when we notice it.
async function ensureDefaultCard(mode, customer) {
  const current = customer.invoice_settings && customer.invoice_settings.default_payment_method;
  if (current && typeof current === 'object') return cardOf(current);
  const pms = await stripe(mode, 'GET', `/customers/${customer.id}/payment_methods`, { type: 'card', limit: 1 });
  const pm = pms.data[0];
  if (!pm) return null;
  await stripe(mode, 'POST', `/customers/${customer.id}`, { invoice_settings: { default_payment_method: pm.id } });
  return cardOf(pm);
}

async function joinDonationPaid(mode, customer, intents) {
  if (customer.metadata && customer.metadata.joinDonationPaid === 'true') return true;
  const list = intents || (await stripe(mode, 'GET', '/payment_intents', { customer: customer.id, limit: 20 })).data;
  const paid = list.some((pi) => pi.status === 'succeeded' && pi.metadata && pi.metadata.type === 'joining_donation');
  if (paid) await stripe(mode, 'POST', `/customers/${customer.id}`, { metadata: { joinDonationPaid: 'true' } });
  return paid;
}

// ---- funeral shares: what is owed, and credit ------------------------

const metaOf = (pi) => (pi && pi.metadata) || {};
const isShare = (pi) => metaOf(pi).type === 'funeral_share';
// An equal share that was declined and is not paid yet.
const isOwedShare = (pi) => isShare(pi) && OWED_STATUSES.includes(pi.status) && metaOf(pi).creditOnly !== 'yes';
const dueOf = (pi) => {
  const m = metaOf(pi);
  return m.dueCents !== undefined ? cents(m.dueCents) : Math.max(0, cents(m.shareCents) - cents(m.creditUsedCents));
};

// Credit = late payments of shares the others had already covered, minus
// credit already used on later shares. `skip` leaves out the funeral being
// charged right now, so trying the same funeral again gives the same numbers.
function creditFrom(intents, skip) {
  let earned = 0;
  let used = 0;
  for (const pi of intents) {
    if (!isShare(pi)) continue;
    const m = metaOf(pi);
    if (pi.status === 'succeeded' && m.covered === 'yes') earned += dueOf(pi);
    if (!(skip && skip(pi))) used += cents(m.creditUsedCents);
  }
  return Math.max(0, earned - used);
}

// How much credit goes toward a share. A card charge can't be under 50c, so
// if only a few cents would be left to charge, a little credit is kept back.
function creditToUse(credit, shareCents) {
  if (credit >= shareCents) return shareCents;
  if (shareCents - credit < MIN_NET_CENTS) return Math.max(0, shareCents - MIN_NET_CENTS);
  return credit;
}

// Why a charge did not go through, for the admin.
function declineReason(e) {
  e = e || {};
  const code = e.decline_code || e.code || '';
  if (code === 'authentication_required') return 'Their bank wants them to approve it. They can pay from My Account.';
  if (code === 'insufficient_funds') return 'Not enough money on the card.';
  if (code === 'expired_card') return 'The card has expired.';
  if (code === 'card_declined' || code === 'generic_decline' || code === 'do_not_honor') return 'The card was declined.';
  return e.message || 'The charge did not go through.';
}

// Why it did not go through, for the contributor (never says lost, stolen or fraud).
function memberReason(e) {
  const code = (e && (e.decline_code || e.code)) || '';
  if (code === 'authentication_required') return 'your bank wanted you to approve it first';
  if (code === 'insufficient_funds' || code === 'card_velocity_exceeded' || code === 'withdrawal_count_limit_exceeded') return 'there wasn’t enough available on the card';
  if (code === 'expired_card') return 'the card has expired';
  if (code) return 'your bank declined it';
  return '';
}

const failedCardOf = (pi) => {
  const pm = pi && pi.last_payment_error && pi.last_payment_error.payment_method;
  return pm && typeof pm === 'object' ? cardOf(pm) : null;
};

// ---- email (Resend) -----------------------------------------------------

const emailReady = () => /^re_/.test(String(process.env.RESEND_API_KEY || '').trim());

async function sendEmail({ to, subject, text, html, key, replyTo, attachments }) {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  if (!/^re_/.test(apiKey)) return { ok: false, notReady: true };
  let res;
  try {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({
        from: EMAIL_FROM,
        to: [to],
        reply_to: replyTo || EMAIL_REPLY_TO,
        subject,
        text,
        html,
        attachments: attachments && attachments.length ? attachments : undefined
      })
    });
  } catch (err) {
    console.error('email: could not reach Resend:', err.message);
    return { ok: false };
  }
  // 409 = this exact email was already sent (same Idempotency-Key), so nothing to do.
  if (res.ok || res.status === 409) return { ok: true };
  const data = await res.json().catch(() => ({}));
  console.error('email: Resend refused it:', res.status, data.name || '', data.message || '');
  return { ok: false, status: res.status, error: data.message || '' };
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const firstNameOf = (name) => cleanText(name, 100).split(' ')[0] || '';

// A plain, safe HTML email. `button` ({ label, href, after }) goes after paragraph number `after`.
function emailHtml(paragraphs, button) {
  const p = (t) => `<p style="margin:0 0 14px;font:15px/1.55 Arial,Helvetica,sans-serif;color:#23241f">${escapeHtml(t)}</p>`;
  const btn = button
    ? `<p style="margin:4px 0 18px"><a href="${escapeHtml(button.href)}" style="display:inline-block;background:#1f4436;color:#ffffff;text-decoration:none;font:600 15px Arial,Helvetica,sans-serif;padding:12px 20px;border-radius:4px">${escapeHtml(button.label)}</a></p>`
    : '';
  const parts = paragraphs.map(p);
  if (btn) parts.splice(Math.min(button.after + 1, parts.length), 0, btn);
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f2e9">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:6px;padding:28px 26px">
${parts.join('\n')}
</div></body></html>`;
}


// ---- receipts ------------------------------------------------------------
// When email (Resend) is set up, the fund sends its own receipts, so members
// see UUFFUNDS rather than the card processor's emails. Payments made this way
// are marked receiptBy: 'uuf' and the card processor is not asked to email a
// receipt. If email is not set up, the old way is kept (receipt_email).
// receiptSent: 'yes' is set once a receipt goes out, so it is never sent twice.

const ORG_EIN = String(process.env.ORG_EIN || '').trim(); // optional, shown on donation receipts
const receiptBy = () => (emailReady() ? 'uuf' : 'processor');
const processorReceiptTo = (email) => (emailReady() ? undefined : (email || undefined));

function receiptEmail(mode, pi, who) {
  const m = metaOf(pi);
  const first = firstNameOf((who && who.name) || '');
  const amount = money(pi.amount);
  const caseName = m.caseName || 'a funeral';
  const count = cents(m.people);
  const forWhom = count > 1 ? ` (${count} people on your account)` : '';
  const fee = cents(m.feeCents);
  const date = new Date(pi.created * 1000).toLocaleDateString('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'long', day: 'numeric' });
  const card = cardLabel(who && who.card);
  const isDonation = m.type === 'joining_donation' || m.type === 'donation';
  const isCover = m.type === 'funeral_share_cover';
  let subject;
  let intro;
  let breakdown = '';
  if (isDonation) {
    subject = 'Receipt: thank you for your donation';
    const where = { both: 'the funeral fund and platform support', split: 'the funeral fund and platform support', platform: 'platform support', funeral: 'the funeral fund' }[m.destination] || 'UUFFUNDS';
    intro = `Thank you for your donation to ${where}. May Allah accept it from you and reward you.`;
  } else if (isCover) {
    subject = `Receipt: your extra share for ${caseName}`;
    intro = `Some contributors' cards didn't go through for ${caseName}, so your account helped cover them${forWhom}. Because of you, the funeral is paid in full. When they pay, it counts toward your next equal share.`;
    const net = cents(m.coverShareCents);
    if (net && fee) breakdown = `That is ${money(net)} toward the funeral plus a ${money(fee)} card fee.`;
  } else {
    subject = `Receipt: your funeral share for ${caseName}`;
    intro = `Thank you. Your equal share of ${caseName}${forWhom} has been paid. JazakAllahu khayran for standing with this family.`;
    const due = cents(m.dueCents);
    if (due && fee) breakdown = `That is your share of ${money(due)} plus a ${money(fee)} card fee.`;
  }
  const lines = [
    `As-salamu alaykum${first ? ` ${first}` : ''},`,
    intro,
    `Amount paid: ${amount}`
  ];
  if (breakdown) lines.push(breakdown);
  if (card) lines.push(`Card: ${card}`);
  lines.push(`Date: ${date}`, `Receipt number: ${pi.id}`);
  if (isDonation) {
    lines.push(`UUFFUNDS is a 501(c)(3) nonprofit organization${ORG_EIN ? ` (EIN ${ORG_EIN})` : ''}. No goods or services were provided in exchange for this donation. Please keep this email for your records.`);
  }
  lines.push('Questions? Just reply to this email.', 'UUFFUNDS · United Ummah Funeral Funds');
  return {
    subject: `${mode === 'test' ? '[TEST] ' : ''}${subject}`,
    text: `${lines.join('\n\n')}\n${SITE_URL}\n`,
    html: emailHtml(lines, null)
  };
}

// Never throws: a receipt problem must never undo or block a payment.
async function sendReceipt(mode, pi, who) {
  try {
    const m = metaOf(pi);
    if (m.receiptBy !== 'uuf' || m.receiptSent === 'yes') return false;
    if (pi.status !== 'succeeded' && pi.status !== 'processing') return false;
    if (!emailReady()) return false;
    const to = cleanEmail(who && who.email);
    if (!to) return false;
    const sent = await sendEmail(Object.assign({ to, key: `${pi.id}-receipt` }, receiptEmail(mode, pi, who)));
    if (!sent.ok) return false;
    await stripe(mode, 'POST', `/payment_intents/${pi.id}`, { metadata: { receiptSent: 'yes' } });
    return true;
  } catch (err) {
    console.error('receipt:', pi && pi.id, err.message);
    return false;
  }
}

// The email about one declined share. step: 0 = right away, 1-4 = the 8, 16, 24 and 32 hour reminders.
function shareEmail(mode, pi, customer, step) {
  const m = metaOf(pi);
  const first = firstNameOf(customer && !customer.deleted ? customer.name : '');
  const amount = money(pi.amount);
  const caseName = m.caseName || 'a funeral';
  const covered = m.covered === 'yes';
  const last = step >= REMINDER_HOURS.length - 1;
  const card = cardLabel(failedCardOf(pi));
  const why = memberReason(pi.last_payment_error);
  const count = cents(m.people); // people on their account (0 on shares from before households)
  const forWhom = count > 1 ? ` (${count} people on your account)` : '';
  const link = `${SITE_URL}/?${mode === 'test' ? 'stripe=test&' : ''}account=pay`;
  const subject = `${mode === 'test' ? '[TEST] ' : ''}${step === 0
    ? 'Your funeral share didn’t go through'
    : last ? 'Last reminder: your funeral share is unpaid' : 'Reminder: your funeral share is still unpaid'}`;
  const top = [
    `As-salamu alaykum${first ? ` ${first}` : ''},`,
    step === 0
      ? `We tried to charge your card${card ? ` (${card})` : ''} for your equal share of ${caseName}${forWhom}, but it didn’t go through${why ? ` because ${why}` : ''}.`
      : `Your equal share of ${caseName}${forWhom} is still unpaid. The charge to your card${card ? ` (${card})` : ''} didn’t go through${why ? ` because ${why}` : ''}.`,
    covered
      ? `The other contributors covered your share for now, so the funeral is paid in full. You still owe your share of ${amount}. When you pay it, it counts toward your next equal share.`
      : `Please pay your share of ${amount}.`
  ];
  const howText = `To pay, open ${link} and log in. Your account will show “Pay now”. You can use a different card, and it will be saved for future shares.`;
  const howHtml = 'To pay, log in to your account. It will show “Pay now”. You can use a different card, and it will be saved for future shares.';
  const bottom = [
    last
      ? 'This is our last reminder. After this, the unpaid amount is written off and we won’t remind you again, as our terms describe.'
      : 'We’ll remind you again in 8 hours. After 32 hours, the unpaid amount is written off, as our terms describe.',
    'Questions? Just reply to this email.',
    'UUFFUNDS · United Ummah Funeral Funds'
  ];
  return {
    subject,
    text: `${[...top, howText, ...bottom].join('\n\n')}\n${SITE_URL}\n`,
    html: emailHtml([...top, howHtml, ...bottom], { label: `Log in and pay ${amount}`, href: link, after: top.length })
  };
}

async function emailAboutShare(mode, pi, customer, step) {
  const to = cleanEmail(pi.receipt_email || (customer && customer.email));
  if (!to) return { ok: false, noAddress: true };
  const content = shareEmail(mode, pi, customer, step);
  return sendEmail(Object.assign({ to, key: `${pi.id}-email-${step}` }, content));
}

// ---- death reports and funeral home invoices -----------------------------
// "Report a death" and the funeral home form on the site send here. Nothing is
// kept on this server: each report is emailed straight to the fund's inbox,
// with any documents attached. If email is not set up yet (or Resend refuses
// it), the site asks the visitor to send the report from their own email app.

const REPORT_FILE_MAX_BYTES = 8 * 1024 * 1024; // 8 MB per document
const REPORT_FILES_MAX_BYTES = 15 * 1024 * 1024; // 15 MB for all documents together
const REPORT_FILE_TYPES = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };
const REPORT_DOCUMENTS = [
  ['invoice', 'Invoice'],
  ['deathCertificate', 'Death certificate'],
  ['burialPermit', 'Burial permit']
];

// A short reference the family and the funeral home can both quote, e.g. R-7KQ2MX.
function reportRef() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return `R-${Array.from(crypto.randomBytes(6), (b) => letters[b % letters.length]).join('')}`;
}

// One uploaded document ({ name, type, data } with base64 data), checked and
// ready to attach to the email. Returns null when nothing was uploaded.
function reportDocument(file, label) {
  if (!file || typeof file !== 'object' || !file.data) return null;
  const ext = REPORT_FILE_TYPES[String(file.type || '').toLowerCase()];
  if (!ext) throw httpError(400, `${label}: please use a PDF, JPG or PNG file.`);
  const content = String(file.data).replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(content)) throw httpError(400, `${label}: the file could not be read. Please try again.`);
  const bytes = Math.floor((content.length * 3) / 4);
  if (bytes > REPORT_FILE_MAX_BYTES) throw httpError(413, `${label} is too large. Please keep each file under 8 MB.`);
  const base = cleanText(file.name, 80).replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[^A-Za-z0-9 ._-]+/g, '').trim() || label;
  return { filename: `${base}.${ext}`, content, bytes };
}

async function submitReport(_mode, req) {
  if (tooMany(`report:${clientIp(req)}`, 6, 10 * 60 * 1000)) {
    throw httpError(429, 'Too many reports from this connection. Please wait a few minutes, or email uuffund@gmail.com.');
  }
  const body = req.body || {};
  const kind = body.kind === 'invoice' ? 'invoice' : 'death';
  const ref = reportRef();
  // A hidden form field that people never see. Bots fill it in: pretend it worked.
  if (cleanText(body.website, 200)) return { ref };

  const field = (name, max) => cleanText(body[name], max || 200);
  const need = (value, what) => {
    if (!value) throw httpError(400, `Please fill in ${what}.`);
    return value;
  };
  const deceased = need(field('deceased', 120), 'the full name of the person who passed away');
  const lines = [`Reference: ${ref}`, `Deceased's full name: ${deceased}`];
  const attachments = [];
  let subject;
  let replyTo;

  if (kind === 'death') {
    const hospital = need(field('hospital'), 'the hospital name');
    const hospitalAddress = field('hospitalAddress', 300);
    const relationship = need(field('relationship', 80), 'your relationship to them');
    const name = need(field('name', 120), 'your full name');
    const phone = need(field('phone', 40), 'your phone number');
    const address = need(field('address', 300), 'your address');
    subject = `Death report: ${deceased} [${ref}]`;
    lines.push(
      `Hospital name: ${hospital}`,
      `Hospital address: ${hospitalAddress || '(not given)'}`,
      `Reporter's relationship to deceased: ${relationship}`,
      `Reporter's full name: ${name}`,
      `Reporter's phone number: ${phone}`,
      `Reporter's address: ${address}`
    );
  } else {
    const funeralHome = need(field('funeralHome', 150), 'the funeral home name');
    const contactName = need(field('contactName', 120), 'the contact name');
    const contactPhone = need(field('contactPhone', 40), 'the funeral home phone number');
    const contactEmail = cleanEmail(body.contactEmail);
    if (!contactEmail) throw httpError(400, 'Please enter a valid funeral home email address.');
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) throw httpError(400, 'Please enter the invoice amount.');
    const files = body.files && typeof body.files === 'object' ? body.files : {};
    let total = 0;
    for (const [key, label] of REPORT_DOCUMENTS) {
      const doc = reportDocument(files[key], label);
      if (!doc) {
        if (key === 'invoice') throw httpError(400, 'Please attach the invoice.');
        continue;
      }
      total += doc.bytes;
      attachments.push({ filename: doc.filename, content: doc.content });
    }
    if (total > REPORT_FILES_MAX_BYTES) throw httpError(413, 'The files are too large together. Please keep them under 15 MB in total.');
    replyTo = contactEmail;
    subject = `Funeral invoice: ${deceased} (${funeralHome}) [${ref}]`;
    lines.push(
      `Reference from the family: ${field('familyRef', 40) || '(none)'}`,
      `Funeral home: ${funeralHome}`,
      `Contact name: ${contactName}`,
      `Phone: ${contactPhone}`,
      `Email: ${contactEmail}`,
      `Invoice amount: ${money(Math.round(amount * 100))}`,
      `Documents attached: ${attachments.map((a) => a.filename).join(', ')}`
    );
  }

  if (!emailReady()) throw httpError(503, 'Reports can’t be sent from the site right now.');
  const intro = kind === 'death' ? 'A death was reported on ummahfuneral.org.' : 'A funeral home sent an invoice on ummahfuneral.org.';
  const result = await sendEmail({
    to: ADMIN_EMAIL,
    subject,
    text: `${[intro, '', ...lines].join('\n')}\n`,
    html: emailHtml([intro, ...lines], null),
    key: `report-${ref}`,
    replyTo,
    attachments
  });
  if (!result.ok) throw httpError(502, 'Reports can’t be sent from the site right now.');
  console.log(`report ${ref}: ${kind} emailed to the fund`);
  return { ref };
}

// ---- routes ------------------------------------------------------------

async function startDonation(mode, req) {
  const user = await requireUser(req); // donations are for logged-in contributors only
  if (tooMany(`donate:${clientIp(req)}`, 10, 10 * 60 * 1000)) {
    throw httpError(429, 'Too many tries. Please wait a few minutes and try again.');
  }
  const body = req.body || {};
  const amount = Math.round(Number(body.amount) * 100);
  if (!Number.isFinite(amount) || amount < DONATION_MIN_CENTS || amount > DONATION_MAX_CENTS) {
    throw httpError(400, 'Please enter an amount between $1 and $10,000.');
  }
  const destination = Object.prototype.hasOwnProperty.call(DESTINATIONS, body.destination) ? body.destination : 'funeral';
  const anonymous = body.anonymous === true;
  const name = anonymous ? '' : cleanText(body.name, 100);
  const email = cleanEmail(body.email) || cleanEmail(user.email);
  if (!email) throw httpError(400, 'Please enter a valid email address for your receipt.');
  const customer = await findCustomer(mode, user, false);

  const intent = await stripe(mode, 'POST', '/payment_intents', {
    amount,
    currency: 'usd',
    customer: customer ? customer.id : undefined,
    payment_method_types: ['card'],
    description: `Sadaqah donation - ${DESTINATIONS[destination]}`,
    receipt_email: processorReceiptTo(email),
    metadata: {
      type: 'donation',
      receiptBy: receiptBy(),
      receiptTo: email,
      firebaseUID: user.uid,
      destination,
      anonymous: anonymous ? 'yes' : 'no',
      donorName: anonymous ? 'Anonymous' : name,
      source: 'ummahfuneral.org'
    }
  });
  return { clientSecret: intent.client_secret };
}

// After a donation goes through, the page calls this so the receipt goes out right away.
async function finishDonation(mode, req) {
  const user = await requireUser(req);
  const id = String((req.body && req.body.intentId) || '');
  if (!/^pi_[A-Za-z0-9]+$/.test(id)) throw httpError(400, 'Missing payment id.');
  const pi = await stripe(mode, 'GET', `/payment_intents/${id}`, { expand: ['payment_method'] });
  const m = metaOf(pi);
  if (m.type !== 'donation' || m.firebaseUID !== user.uid) throw httpError(403, 'This donation belongs to another account.');
  const pm = pi.payment_method && typeof pi.payment_method === 'object' ? pi.payment_method : null;
  const name = m.anonymous === 'yes' ? '' : (m.donorName || '');
  const sent = await sendReceipt(mode, pi, { email: m.receiptTo || user.email, name, card: cardOf(pm) });
  return { ok: true, receipt: sent };
}

// One optional donation amount: 0, or $1 to $10,000, in cents.
function donationPart(value) {
  if (value === undefined || value === null) return 0;
  const amount = Number(value);
  if (!Number.isInteger(amount) || (amount !== 0 && (amount < DONATION_MIN_CENTS || amount > DONATION_MAX_CENTS))) {
    throw httpError(400, 'Please choose a donation between $1 and $10,000, or no donation.');
  }
  return amount;
}

// Saving a card. With donations (optional, chosen when joining: one to the
// funeral fund, one to the platform) the card is charged their total once and
// saved; without any it is only saved.
async function startCardStep(mode, req) {
  const user = await requireUser(req);
  if (tooMany(`card:${user.uid}`, 10, 10 * 60 * 1000)) {
    throw httpError(429, 'Too many tries. Please wait a few minutes and try again.');
  }
  const body = req.body || {};
  let fund = donationPart(body.donationCents);
  const platform = donationPart(body.platformCents);
  if ((body.donationCents === undefined || body.donationCents === null) && body.platformCents === undefined && body.want === 'payment') {
    fund = OLD_JOIN_DONATION_CENTS; // a page from before the donation became optional
  }
  const donation = fund + platform;
  if (donation > DONATION_MAX_CENTS) throw httpError(400, 'Please choose donations of $10,000 or less in total.');
  const name = cleanText(body.name, 100);
  // Sent when joining: how many people are on their account, including them,
  // and the name and relationship of each person they add.
  const householdSize = householdSizeFrom(body.householdSize);
  const members = householdMembersFrom(body.householdMembers, householdSize);
  const customer = await findOrCreateCustomer(mode, user, name, householdSize, members);
  const metadata = { firebaseUID: user.uid, source: 'ummahfuneral.org' };

  if (!donation) {
    const setup = await stripe(mode, 'POST', '/setup_intents', {
      customer: customer.id,
      usage: 'off_session',
      payment_method_types: ['card'],
      metadata: Object.assign({ type: 'card_save' }, metadata)
    });
    return { kind: 'setup', clientSecret: setup.client_secret };
  }

  const destination = fund && platform ? 'both' : platform ? 'platform' : 'funeral';
  const where = { both: 'Funeral fund and platform support', platform: 'Platform support', funeral: 'Funeral fund' }[destination];
  const intent = await stripe(mode, 'POST', '/payment_intents', {
    amount: donation,
    currency: 'usd',
    customer: customer.id,
    setup_future_usage: 'off_session',
    payment_method_types: ['card'],
    description: `Sadaqah donation - joining - ${where}`,
    receipt_email: processorReceiptTo(user.email),
    metadata: Object.assign({
      type: 'joining_donation',
      receiptBy: receiptBy(),
      destination,
      fundCents: String(fund),
      platformCents: String(platform)
    }, metadata)
  });
  return { kind: 'payment', amount: donation, clientSecret: intent.client_secret };
}

async function finishCardStep(mode, req) {
  const user = await requireUser(req);
  const id = String((req.body && req.body.intentId) || '');
  if (!/^(pi|seti)_[A-Za-z0-9]+$/.test(id)) throw httpError(400, 'Missing payment id.');
  const isPayment = id.startsWith('pi_');
  const intent = await stripe(mode, 'GET', `${isPayment ? '/payment_intents/' : '/setup_intents/'}${id}`, {
    expand: ['payment_method']
  });
  if (!intent.metadata || intent.metadata.firebaseUID !== user.uid || !intent.customer) {
    throw httpError(403, 'This card step belongs to another account.');
  }
  if (intent.status !== 'succeeded') throw httpError(409, 'Your card was not confirmed yet.');
  const pm = intent.payment_method;
  const update = { invoice_settings: { default_payment_method: pm.id } };
  if (isPayment && intent.metadata.type === 'joining_donation') update.metadata = { joinDonationPaid: 'true' };
  await stripe(mode, 'POST', `/customers/${intent.customer}`, update);
  if (isPayment) await sendReceipt(mode, intent, { email: user.email, name: user.name || '', card: cardOf(pm) });
  return { card: cardOf(pm) };
}

function owedView(pi, now) {
  const m = metaOf(pi);
  return {
    id: pi.id,
    caseName: m.caseName || 'Funeral share',
    amountCents: pi.amount,
    people: cents(m.people) || 1,
    created: pi.created,
    covered: m.covered === 'yes',
    writtenOff: now - pi.created >= WRITE_OFF_SECONDS
  };
}

async function cardStatus(mode, req) {
  const user = await requireUser(req);
  const customer = await findCustomer(mode, user, true);
  if (!customer) return { card: null, joinPaid: false, owed: [], creditCents: 0, people: 1, members: [] };
  const card = await ensureDefaultCard(mode, customer);
  const intents = await customerIntents(mode, customer.id);
  const joinPaid = await joinDonationPaid(mode, customer, intents);
  const now = nowSeconds();
  const missed = intents.filter((pi) => metaOf(pi).receiptBy === 'uuf' && metaOf(pi).receiptSent !== 'yes'
    && pi.status === 'succeeded' && now - pi.created < 7 * 24 * 3600).slice(0, 3);
  for (const pi of missed) await sendReceipt(mode, pi, { email: metaOf(pi).receiptTo || user.email, name: customer.name || '', card });
  const owed = intents
    .filter((pi) => isOwedShare(pi) && now - pi.created < SHOW_OWED_SECONDS)
    .map((pi) => owedView(pi, now));
  return { card, joinPaid, owed, creditCents: creditFrom(intents), people: peopleOn(customer), members: membersOn(customer) };
}

// The contributor pays a declined share themselves (any card; it is saved).
async function startSharePayment(mode, req) {
  const user = await requireUser(req);
  if (tooMany(`pay:${user.uid}`, 10, 10 * 60 * 1000)) {
    throw httpError(429, 'Too many tries. Please wait a few minutes and try again.');
  }
  const id = String((req.body && req.body.intentId) || '');
  if (!/^pi_[A-Za-z0-9]+$/.test(id)) throw httpError(400, 'Missing payment id.');
  const pi = await stripe(mode, 'GET', `/payment_intents/${id}`);
  const m = metaOf(pi);
  if (m.firebaseUID !== user.uid || !isShare(pi) || m.creditOnly === 'yes' || !pi.customer) {
    throw httpError(403, 'This share belongs to another account.');
  }
  if (pi.status === 'succeeded' || pi.status === 'processing') throw httpError(409, 'This share is already paid. Thank you!');
  if (!OWED_STATUSES.includes(pi.status)) throw httpError(409, 'This share can no longer be paid here. Please reply to one of our emails.');
  if (pi.setup_future_usage !== 'off_session') {
    await stripe(mode, 'POST', `/payment_intents/${id}`, { setup_future_usage: 'off_session' });
  }
  return { clientSecret: pi.client_secret, amountCents: pi.amount };
}

async function finishSharePayment(mode, req) {
  const user = await requireUser(req);
  const id = String((req.body && req.body.intentId) || '');
  if (!/^pi_[A-Za-z0-9]+$/.test(id)) throw httpError(400, 'Missing payment id.');
  const pi = await stripe(mode, 'GET', `/payment_intents/${id}`, { expand: ['payment_method'] });
  const m = metaOf(pi);
  if (m.firebaseUID !== user.uid || !isShare(pi) || !pi.customer) throw httpError(403, 'This share belongs to another account.');
  if (pi.status !== 'succeeded' && pi.status !== 'processing') throw httpError(409, 'Your payment was not confirmed yet.');
  const pm = pi.payment_method && typeof pi.payment_method === 'object' ? pi.payment_method : null;
  const update = {};
  if (pm) update.invoice_settings = { default_payment_method: pm.id };
  if (m.covered === 'yes') update.metadata = { hasCredit: 'yes' };
  if (Object.keys(update).length) await stripe(mode, 'POST', `/customers/${pi.customer}`, update);
  if (m.latePaid !== 'yes') await stripe(mode, 'POST', `/payment_intents/${id}`, { metadata: { latePaid: 'yes' } });
  await sendReceipt(mode, pi, { email: user.email, name: user.name || '', card: cardOf(pm) });
  const intents = await customerIntents(mode, pi.customer);
  return { card: cardOf(pm), covered: m.covered === 'yes', creditCents: creditFrom(intents) };
}

// Every contributor's Stripe customer and saved card, by Firebase login id.
async function contributorCards(mode) {
  const byUid = {};
  let startingAfter;
  for (let page = 0; page < 20; page += 1) {
    const list = await stripe(mode, 'GET', '/customers', {
      limit: 100,
      starting_after: startingAfter,
      expand: ['data.invoice_settings.default_payment_method']
    });
    for (const customer of list.data) {
      const uid = customer.metadata && customer.metadata.firebaseUID;
      if (!uid) continue;
      const card = await ensureDefaultCard(mode, customer);
      const current = customer.invoice_settings && customer.invoice_settings.default_payment_method;
      const pmId = current && typeof current === 'object' ? current.id : null;
      if (card || !byUid[uid]) {
        byUid[uid] = { customer, card, pmId, joinPaid: customer.metadata.joinDonationPaid === 'true' };
      }
    }
    if (!list.has_more || !list.data.length) break;
    startingAfter = list.data[list.data.length - 1].id;
  }
  return byUid;
}

async function adminCards(mode, req) {
  await requireAdmin(req);
  const byUid = await contributorCards(mode);
  const cards = {};
  const entries = Object.entries(byUid);
  await inBatches(entries, 5, async ([uid, entry]) => {
    let creditCents = 0;
    if (entry.customer.metadata.hasCredit === 'yes') {
      creditCents = creditFrom(await customerIntents(mode, entry.customer.id));
    }
    cards[uid] = { card: entry.card, joinPaid: entry.joinPaid, creditCents, people: peopleOn(entry.customer), members: membersOn(entry.customer) };
  });
  return { cards };
}

// ---- charging a funeral's equal share ------------------------------------

const caseIdFor = (caseName) => `case_${sha(cleanText(caseName, 60).toLowerCase()).slice(0, 24)}`;

function shareResult(person) {
  return {
    uid: person.uid,
    people: person.count,
    status: person.status,
    already: !!person.already,
    amountCents: person.amountCents || 0,
    creditUsedCents: person.creditUsed || 0,
    reason: person.reason || ''
  };
}

// Fill in a person from a payment for this funeral that already exists.
async function useExistingShare(mode, person, pi) {
  const m = metaOf(pi);
  person.share = pi;
  person.already = true;
  person.creditUsed = cents(m.creditUsedCents);
  person.due = dueOf(pi);
  if (m.creditOnly === 'yes') {
    person.status = 'credit';
    person.amountCents = 0;
    if (pi.status !== 'canceled') await cancelPlaceholder(mode, pi.id);
  } else if (pi.status === 'succeeded' || pi.status === 'processing') {
    person.status = 'charged';
    person.amountCents = pi.amount;
  } else if (OWED_STATUSES.includes(pi.status)) {
    person.status = 'failed';
    person.amountCents = pi.amount;
    person.reason = declineReason(pi.last_payment_error);
  } else {
    person.status = 'canceled';
    person.amountCents = 0;
    person.reason = 'This share was canceled in the payment dashboard.';
  }
}

async function cancelPlaceholder(mode, id) {
  try {
    await stripe(mode, 'POST', `/payment_intents/${id}/cancel`, { cancellation_reason: 'abandoned' });
  } catch (err) {
    console.error('charge-shares: could not cancel the credit record', id, err.message);
  }
}

async function findShareFor(mode, person, caseId, since) {
  const intents = await customerIntents(mode, person.customer.id);
  person.intents = intents;
  return intents.find((pi) => isShare(pi) && metaOf(pi).caseId === caseId && pi.created >= since) || null;
}

// Charge one funeral's equal share to every listed contributor's saved card.
// The cost is split per person: each account pays one equal share for every
// person on it (the contributor plus their household, saved on their Stripe
// customer when they joined; see peopleOn).
// The admin page sends the Active contributors and the per-person amount and
// number of people it showed in the preview; the server works them out again
// and refuses if they differ, so nobody is charged a number the admin did not see.
async function chargeShares(mode, req) {
  await requireAdmin(req);
  const body = req.body || {};
  const caseName = cleanText(body.caseName, 60);
  const totalCents = Number(body.totalCents);
  const donationCents = Number(body.donationCents || 0);
  const cover = body.cover !== false; // the terms: a declined share is covered by the others right away
  const uids = Array.isArray(body.uids) ? [...new Set(body.uids.map(String))] : [];
  if (!caseName) throw httpError(400, 'Please name the funeral (for example, Funeral of [name]).');
  if (!Number.isInteger(totalCents) || totalCents < 100) throw httpError(400, 'Please enter the total funeral cost.');
  if (!Number.isInteger(donationCents) || donationCents < 0) throw httpError(400, 'Donations to apply must be $0 or more.');
  if (donationCents >= totalCents) throw httpError(400, 'Donations already cover this cost, so nobody needs to be charged.');
  if (!uids.length || uids.length > 2000) throw httpError(400, 'No contributors to charge.');
  const caseId = caseIdFor(caseName);

  const byUid = await contributorCards(mode);
  const eligible = uids.filter((uid) => byUid[uid] && byUid[uid].card && byUid[uid].pmId);
  if (!eligible.length) throw httpError(400, 'None of these contributors has a saved card.');
  const countOf = Object.fromEntries(eligible.map((uid) => [uid, peopleOn(byUid[uid].customer)]));
  const totalPeople = sum(eligible.map((uid) => countOf[uid]));
  const shareCents = Math.ceil((totalCents - donationCents) / totalPeople); // one person's share
  const chargeCents = withFee(shareCents); // what a one-person account is charged
  if (chargeCents > MAX_SHARE_CENTS) throw httpError(400, 'Each person’s share would be over $5,000. Please check the amount.');
  if (shareCents < MIN_NET_CENTS) throw httpError(400, 'Each person’s share would be under the smallest card charge allowed (50¢). Please check the amount.');
  const expectedPeople = body.expectedPeople === undefined ? totalPeople : Number(body.expectedPeople);
  if (Number(body.expectedChargeCents) !== chargeCents || Number(body.expectedCount) !== eligible.length || expectedPeople !== totalPeople) {
    throw httpError(409, 'The numbers changed since your preview (someone added or removed a card or a household member). Please preview again.');
  }

  const since = nowSeconds() - SAME_CASE_SECONDS;
  const isThisCase = (pi) => metaOf(pi).caseId === caseId && pi.created >= since;
  // One entry per account. count = how many people it pays for; owes = its share before credit.
  const people = eligible.map((uid) => ({
    uid,
    customer: byUid[uid].customer,
    pmId: byUid[uid].pmId,
    card: byUid[uid].card,
    count: countOf[uid],
    owes: shareCents * countOf[uid]
  }));
  const shareMeta = (person, use, due, extra) => Object.assign({
    type: 'funeral_share',
    caseId,
    caseName,
    shareCents: String(person.owes),
    perPersonCents: String(shareCents),
    people: String(person.count),
    creditUsedCents: String(use),
    dueCents: String(due),
    firebaseUID: person.uid,
    source: 'ummahfuneral.org admin'
  }, extra);
  const forPeople = (person) => (person.count > 1 ? ` (${person.count} people)` : '');

  // 1) Everyone's equal share (credit first, then the card).
  await inBatches(people, 5, async (person) => {
    const key = `${caseId}-${person.uid}`;
    try {
      const existing = await findShareFor(mode, person, caseId, since);
      if (existing) return useExistingShare(mode, person, existing);
      const use = creditToUse(creditFrom(person.intents, isThisCase), person.owes);
      const due = person.owes - use;
      person.creditUsed = use;
      person.due = due;
      if (due === 0) {
        // Paid in full from credit. A canceled $0.50 placeholder records it, so
        // the same credit can never be used twice. Nothing is charged.
        const record = await stripe(mode, 'POST', '/payment_intents', {
          amount: 50,
          currency: 'usd',
          customer: person.customer.id,
          payment_method_types: ['card'],
          description: `Funeral equal share - ${caseName}${forPeople(person)} (paid from credit, nothing charged)`,
          metadata: shareMeta(person, use, 0, { feeCents: '0', creditOnly: 'yes' })
        }, key);
        await cancelPlaceholder(mode, record.id);
        person.share = record;
        person.status = 'credit';
        person.amountCents = 0;
        return undefined;
      }
      const amount = withFee(due);
      const intent = await stripe(mode, 'POST', '/payment_intents', {
        amount,
        currency: 'usd',
        customer: person.customer.id,
        payment_method: person.pmId,
        payment_method_types: ['card'],
        off_session: 'true',
        confirm: 'true',
        description: `Funeral equal share - ${caseName}${forPeople(person)}`,
        receipt_email: processorReceiptTo(person.customer.email),
        metadata: shareMeta(person, use, due, { feeCents: String(amount - due), receiptBy: receiptBy() })
      }, key);
      person.share = intent;
      person.amountCents = amount;
      person.status = intent.status === 'succeeded' || intent.status === 'processing' ? 'charged' : 'failed';
      if (person.status === 'failed') person.reason = 'The charge did not go through.';
      else await sendReceipt(mode, intent, { email: person.customer.email, name: person.customer.name || '', card: person.card });
    } catch (err) {
      if (isIdempotencyClash(err)) {
        // Started earlier with different numbers: use what really happened then.
        const existing = await findShareFor(mode, person, caseId, since).catch(() => null);
        if (existing) return useExistingShare(mode, person, existing);
      }
      const declined = err.stripeError && err.stripeError.payment_intent;
      if (declined && declined.id) {
        person.share = declined;
        person.status = 'failed';
        person.amountCents = declined.amount || person.amountCents || 0;
        person.reason = declineReason(err.stripeError);
      } else {
        if (!err.stripeError) console.error('charge-shares:', err.message);
        person.status = 'error';
        person.reason = err.expose ? err.message : 'Could not reach the payment processor for this person. Nothing was charged to them. Press "Try again".';
      }
    }
    return undefined;
  });

  // 2) Declined shares are split among everyone whose share went through,
  //    per person again: an account with 5 people covers 5 parts.
  const uncovered = people.filter((p) => p.status === 'failed' && p.share && !metaOf(p.share).covered);
  const coverers = people.filter((p) => p.status === 'charged' || p.status === 'credit');
  let coverInfo = null;
  let coveredMark = 'no';
  let roundKey = '';
  if (uncovered.length) {
    const shortfall = sum(uncovered.map((p) => p.due || 0));
    const coverPeople = sum(coverers.map((p) => p.count));
    const perPerson = coverPeople ? Math.ceil(shortfall / coverPeople) : 0;
    // A card charge can't be under 50c, so an account never covers less than that.
    const coverShareOf = (person) => Math.max(perPerson * person.count, MIN_NET_CENTS);
    if (!cover) {
      coverInfo = { skipped: 'off', shortfallCents: shortfall };
    } else if (!coverers.length) {
      coverInfo = { skipped: 'nobody', shortfallCents: shortfall };
    } else if (Math.max(perPerson, MIN_NET_CENTS) > shareCents) {
      // Too many cards declined: never charge anyone more than double their share automatically.
      coverInfo = { skipped: 'too_many', shortfallCents: shortfall };
    } else {
      roundKey = sha(uncovered.map((p) => p.share.id).sort().join(',')).slice(0, 12);
      const results = [];
      await inBatches(coverers, 5, async (person) => {
        const coverShare = coverShareOf(person);
        const coverCharge = withFee(coverShare);
        const done = (person.intents || []).find((pi) => metaOf(pi).type === 'funeral_share_cover' && metaOf(pi).round === roundKey && isThisCase(pi));
        if (done && (done.status === 'succeeded' || done.status === 'processing')) {
          results.push({ uid: person.uid, people: person.count, status: 'charged', already: true, amountCents: done.amount, netCents: cents(metaOf(done).coverShareCents), reason: '' });
          return;
        }
        try {
          const intent = await stripe(mode, 'POST', '/payment_intents', {
            amount: coverCharge,
            currency: 'usd',
            customer: person.customer.id,
            payment_method: person.pmId,
            payment_method_types: ['card'],
            off_session: 'true',
            confirm: 'true',
            description: `Funeral share cover - ${caseName}${forPeople(person)}`,
            receipt_email: processorReceiptTo(person.customer.email),
            metadata: {
              type: 'funeral_share_cover',
              receiptBy: receiptBy(),
              caseId,
              caseName,
              coverShareCents: String(coverShare),
              perPersonCents: String(perPerson),
              people: String(person.count),
              feeCents: String(coverCharge - coverShare),
              covers: String(uncovered.length),
              round: roundKey,
              firebaseUID: person.uid,
              source: 'ummahfuneral.org admin'
            }
          }, `${caseId}-cover-${roundKey}-${person.uid}`);
          const ok = intent.status === 'succeeded' || intent.status === 'processing';
          if (ok) await sendReceipt(mode, intent, { email: person.customer.email, name: person.customer.name || '', card: person.card });
          results.push({ uid: person.uid, people: person.count, status: ok ? 'charged' : 'failed', already: false, amountCents: coverCharge, netCents: coverShare, reason: ok ? '' : 'The charge did not go through.' });
        } catch (err) {
          if (!err.stripeError) console.error('charge-shares cover:', err.message);
          results.push({ uid: person.uid, people: person.count, status: 'failed', already: false, amountCents: coverCharge, netCents: coverShare, reason: declineReason(err.stripeError) });
        }
      });
      const coverOk = results.filter((r) => r.status === 'charged').length;
      coveredMark = coverOk === coverers.length ? 'yes' : 'partial';
      const onePerson = Math.max(perPerson, MIN_NET_CENTS);
      coverInfo = {
        shortfallCents: shortfall,
        perPersonCents: perPerson,
        // What a one-person account covered (bigger households covered more).
        coverShareCents: onePerson,
        coverChargeCents: withFee(onePerson),
        // What the fund is still short because some cover charges were declined.
        missedCents: sum(results.filter((r) => r.status !== 'charged').map((r) => r.netCents || 0)),
        charged: coverOk,
        failed: results.length - coverOk,
        results
      };
    }
  }

  // 3) Record it on each declined share and send the first email.
  const emails = { ready: emailReady(), sent: 0, failed: 0 };
  for (const person of uncovered) {
    const pi = person.share;
    let sent = false;
    if (emails.ready) {
      if (emails.sent + emails.failed > 0) await sleep(600); // Resend allows a couple of emails a second
      const withMark = Object.assign({}, pi, { metadata: Object.assign({}, metaOf(pi), { covered: coveredMark }) });
      const result = await emailAboutShare(mode, withMark, person.customer, 0);
      sent = result.ok;
      if (sent) emails.sent += 1;
      else emails.failed += 1;
    }
    const metadata = { covered: coveredMark, emailsSent: sent ? '1' : '0' };
    if (roundKey) metadata.coverRound = roundKey;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await stripe(mode, 'POST', `/payment_intents/${pi.id}`, { metadata });
        break;
      } catch (err) {
        console.error('charge-shares: could not mark', pi.id, err.message);
      }
    }
  }

  const charged = people.filter((p) => p.status === 'charged');
  const newlyCharged = charged.filter((p) => !p.already);
  return {
    caseId,
    caseName,
    shareCents, // one person's share
    chargeCents, // what a one-person account is charged (share + fee)
    feeCents: chargeCents - shareCents,
    totalPeople,
    accounts: people.length,
    charged: newlyCharged.length,
    already: people.filter((p) => p.already).length,
    allAlready: people.every((p) => p.already),
    failed: people.filter((p) => p.status === 'failed' || p.status === 'error').length,
    fromCredit: people.filter((p) => p.status === 'credit' && !p.already).length,
    collectedCents: sum(newlyCharged.map((p) => p.amountCents)),
    results: people.map(shareResult),
    cover: coverInfo,
    emails
  };
}

// ---- reminders ---------------------------------------------------------

// Which email is due for a share declined `age` seconds ago (0 to 4).
function dueStep(age) {
  let step = 0;
  REMINDER_HOURS.forEach((h, i) => { if (age >= h * HOUR) step = i; });
  return step;
}

async function runReminders(mode) {
  const summary = { mode, checked: 0, sent: 0, failed: 0, ready: emailReady() };
  if (!summary.ready || !modeReady(mode)) return summary;
  const now = nowSeconds();
  const since = now - (Math.max(...REMINDER_HOURS) + 8) * HOUR;
  for (const status of ['requires_payment_method', 'requires_action']) {
    const found = await searchIntents(mode, `metadata["type"]:"funeral_share" AND status:"${status}" AND created>${since}`, ['data.customer']);
    for (const pi of found) {
      if (!isOwedShare(pi)) continue; // paid since (search can be a minute behind)
      summary.checked += 1;
      const age = now - pi.created;
      if (age < 5 * 60) continue; // the charge itself sends the first email
      const step = dueStep(age);
      const sentSoFar = cents(metaOf(pi).emailsSent);
      if (sentSoFar > step || sentSoFar >= REMINDER_HOURS.length) continue;
      const customer = pi.customer && typeof pi.customer === 'object' ? pi.customer : null;
      const result = await emailAboutShare(mode, pi, customer, step);
      if (result.ok) {
        summary.sent += 1;
        try {
          await stripe(mode, 'POST', `/payment_intents/${pi.id}`, { metadata: { emailsSent: String(step + 1) } });
        } catch (err) {
          console.error('reminders: could not record the email on', pi.id, err.message);
        }
      } else {
        summary.failed += 1;
      }
      await sleep(600); // Resend allows a couple of emails a second
    }
  }
  return summary;
}

async function scheduledReminders(_mode, req) {
  await requireScheduler(req);
  const runs = [];
  for (const mode of ['live', 'test']) {
    try {
      runs.push(await runReminders(mode));
    } catch (err) {
      console.error(`reminders (${mode}):`, err.message);
      runs.push({ mode, error: true });
    }
  }
  console.log('reminders:', JSON.stringify(runs));
  return { runs };
}

async function adminRunReminders(mode, req) {
  await requireAdmin(req);
  return runReminders(mode);
}

async function adminTestEmail(mode, req) {
  const admin = await requireAdmin(req);
  if (tooMany(`test-email:${admin.uid}`, 5, 10 * 60 * 1000)) throw httpError(429, 'Too many test emails. Please wait a few minutes.');
  if (!emailReady()) throw httpError(503, 'Email is not set up yet: RESEND_API_KEY is missing on the payments server.');
  const paragraphs = [
    'As-salamu alaykum,',
    'This is a test email from the UUFFUNDS payments server. If you can read it, payment reminder emails are working.',
    'UUFFUNDS · United Ummah Funeral Funds'
  ];
  const result = await sendEmail({
    to: ADMIN_EMAIL,
    subject: 'UUFFUNDS test email',
    text: `${paragraphs.join('\n\n')}\n`,
    html: emailHtml(paragraphs, null),
    key: `test-${Date.now()}`
  });
  if (!result.ok) {
    throw httpError(502, `Resend did not send it${result.error ? `: ${result.error}` : ''}. Check that ummahfuneral.org shows as Verified in Resend.`);
  }
  return { sentTo: ADMIN_EMAIL };
}

// Unpaid shares (last 30 days) and late payments, for the admin page.
async function adminOwed(mode, req) {
  await requireAdmin(req);
  const now = nowSeconds();
  const since = now - SHOW_OWED_SECONDS;
  const owed = [];
  for (const status of ['requires_payment_method', 'requires_action']) {
    const found = await searchIntents(mode, `metadata["type"]:"funeral_share" AND status:"${status}" AND created>${since}`);
    for (const pi of found) {
      if (!isOwedShare(pi)) continue;
      const m = metaOf(pi);
      const sent = Math.min(cents(m.emailsSent), REMINDER_HOURS.length);
      const next = sent < REMINDER_HOURS.length ? pi.created + REMINDER_HOURS[sent] * HOUR : null;
      owed.push(Object.assign(owedView(pi, now), {
        uid: m.firebaseUID || '',
        emailsSent: sent,
        nextEmailAt: next,
        reason: declineReason(pi.last_payment_error)
      }));
    }
  }
  const paid = (await searchIntents(mode, `metadata["type"]:"funeral_share" AND metadata["latePaid"]:"yes" AND created>${since}`))
    .filter((pi) => pi.status === 'succeeded' || pi.status === 'processing')
    .map((pi) => ({ id: pi.id, uid: metaOf(pi).firebaseUID || '', caseName: metaOf(pi).caseName || '', amountCents: pi.amount, created: pi.created, covered: metaOf(pi).covered === 'yes' }));
  owed.sort((a, b) => b.created - a.created);
  paid.sort((a, b) => b.created - a.created);
  return { emailReady: emailReady(), owed, paid };
}

// Every donation that went through (on its own from My Account, or when joining), newest first, for the admin page.
async function adminDonations(mode, req) {
  await requireAdmin(req);
  const found = [];
  for (const type of ['donation', 'joining_donation']) {
    found.push(...await searchIntents(mode, `metadata["type"]:"${type}" AND status:"succeeded"`, ['data.customer', 'data.latest_charge']));
  }
  const donations = found.map((pi) => {
    const m = metaOf(pi);
    const c = pi.customer && typeof pi.customer === 'object' && !pi.customer.deleted ? pi.customer : null;
    const charge = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
    const refunded = charge ? cents(charge.amount_refunded) : 0;
    return {
      id: pi.id,
      created: pi.created,
      amountCents: pi.amount_received || pi.amount,
      refundedCents: refunded,
      kind: m.type === 'joining_donation' ? 'joining' : 'donation',
      destination: m.destination || 'funeral',
      anonymous: m.anonymous === 'yes',
      donorName: m.donorName && m.donorName !== 'Anonymous' ? m.donorName : '',
      accountName: c ? (c.name || '') : '',
      email: (c && c.email) || m.receiptTo || pi.receipt_email || '',
      uid: m.firebaseUID || (c && c.metadata && c.metadata.firebaseUID) || '',
      usedAt: cents(m.usedAt),
      usedFor: m.usedFor || ''
    };
  });
  donations.sort((a, b) => b.created - a.created);
  const net = (d) => d.amountCents - d.refundedCents;
  return {
    donations,
    totalCents: sum(donations.map(net)),
    availableCents: sum(donations.filter((d) => !d.usedAt).map(net))
  };
}

// "Clear": marks every donation that is still available as used (for example, put toward a
// funeral), so the available amount goes back to $0. Nothing is refunded or deleted; each
// donation keeps a note of what it was used for and when.
async function adminClearDonations(mode, req) {
  await requireAdmin(req);
  const note = cleanText((req.body && req.body.note) || '', 80) || 'Used for a funeral';
  const now = String(nowSeconds());
  const found = [];
  for (const type of ['donation', 'joining_donation']) {
    found.push(...await searchIntents(mode, `metadata["type"]:"${type}" AND status:"succeeded"`, ['data.latest_charge']));
  }
  const open = found.filter((pi) => !cents(metaOf(pi).usedAt));
  let clearedCents = 0;
  for (const pi of open) {
    await stripe(mode, 'POST', `/payment_intents/${pi.id}`, { metadata: { usedAt: now, usedFor: note } });
    const charge = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
    clearedCents += (pi.amount_received || pi.amount) - (charge ? cents(charge.amount_refunded) : 0);
  }
  return { cleared: open.length, clearedCents, note };
}

// ---- My Account: changing their details and family members ---------------

const CONFLICT = 'Your account was changed somewhere else in the meantime. Please look it over and save again.';
const BUSY = 'Your account is being updated right now. Please try again in a moment.';
const NO_RECORD = 'We could not find your account details. Please log out and log in again.';
const NAME_LOCKED = "Names can't be changed after they're saved. If a name is spelled wrong, please email uuffund@gmail.com.";
const fullNameOf = (first, last) => [first, last].filter(Boolean).join(' ').trim();
const textOf = (value, max) => (typeof value === 'string' ? cleanText(value, max) : '');

function nameFrom(value) {
  const name = textOf(value, 100);
  if (!name) throw httpError(400, 'Please enter your first and last name.');
  return name;
}

// A phone number as people type it: digits, with spaces, dashes, dots, brackets or a + in front.
function phoneFrom(value) {
  const phone = textOf(value, 30);
  const digits = phone.replace(/\D/g, '').length;
  if (!/^\+?[\d\s().-]+$/.test(phone) || digits < 7 || digits > 15) throw httpError(400, 'Please enter a valid phone number.');
  return phone;
}

// A date of birth as YYYY-MM-DD: a real date, from 1900 to today.
function dobFrom(value) {
  const m = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim()) : null;
  const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  const ok = !!d && d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3]
    && +m[1] >= 1900 && d.getTime() <= Date.now() + DAY * 1000;
  if (!ok) throw httpError(400, 'Please enter a real date of birth.');
  return m[0];
}

// The people they want after themselves, in order: [{ from, name, relationship }], where
// from is the person's number in the list the page showed them (2, 3, ...), or 0 for
// someone new. Anyone from that list who is left out is taken off.
function membersWanted(value) {
  if (!Array.isArray(value)) throw httpError(400, MEMBERS_ERROR);
  if (value.length > MAX_PEOPLE - 1) throw httpError(400, `That's the most for one account (${MAX_PEOPLE} people).`);
  const used = new Set();
  return value.map((m) => {
    if (!m || typeof m !== 'object') throw httpError(400, MEMBERS_ERROR);
    const from = m.from === undefined || m.from === null || m.from === 0 ? 0 : m.from;
    if (from !== 0 && !(Number.isInteger(from) && from >= 2 && from <= MAX_PEOPLE && !used.has(from))) throw httpError(400, MEMBERS_ERROR);
    if (from) used.add(from);
    const name = textOf(m.name, 100);
    const relationship = typeof m.relationship === 'string' ? m.relationship : '';
    if (!name || !RELATIONSHIPS.includes(relationship)) throw httpError(400, MEMBERS_ERROR);
    return { from, name, relationship };
  });
}

// True when the family members the page showed them are still the ones saved.
const sameMembers = (seen, current) => Array.isArray(seen) && seen.length === current.length
  && seen.every((s, i) => !!s && typeof s === 'object' && textOf(s.name, 100) === current[i].name
    && (s.relationship === undefined || s.relationship === null ? '' : s.relationship) === current[i].relationship);

// The new list of people and an entry for each change. Each person keeps when they
// were added (since); a relationship that changes, or a name given for someone who had
// none (accounts from before names were asked for), gets today's date as edited, so the
// pages show it next to the name. (saveAccount has already refused a changed name.)
function memberChanges(current, wanted, now, mode, by) {
  const next = [];
  const entries = [];
  const kept = new Set();
  const today = Math.floor(now.getTime() / 1000);
  wanted.forEach((w) => {
    const person = next.length + 2;
    if (w.from) {
      const old = current[w.from - 2];
      if (!old) throw httpError(400, MEMBERS_ERROR);
      kept.add(w.from);
      const renamed = old.name !== w.name;
      const related = old.relationship !== w.relationship;
      const edited = renamed || related ? today : old.edited;
      next.push(Object.assign({ name: w.name, relationship: w.relationship }, old.since ? { since: old.since } : {}, edited ? { edited } : {}));
      if (renamed || related) {
        entries.push({ at: now, by, type: 'member_changed', person, fromName: old.name, fromRelationship: old.relationship, name: w.name, relationship: w.relationship, mode });
      }
    } else {
      next.push({ name: w.name, relationship: w.relationship, since: today });
      entries.push({ at: now, by, type: 'member_added', person, name: w.name, relationship: w.relationship, mode });
    }
  });
  current.forEach((old, i) => {
    if (!kept.has(i + 2)) entries.push({ at: now, by, type: 'member_removed', person: i + 2, name: old.name, relationship: old.relationship, mode });
  });
  return { next, entries };
}

// ---- one change at a time for each account -----------------------------------
// The family members live at Stripe and the list of changes in Firestore, and both must
// always tell the same story. So changes to one account never overlap:
// - on one copy of this server, they wait for each other (oneAtATime);
// - across copies (Cloud Run can run several), a change to family members first puts a
//   short lock on the record (editLock, only if nobody holds one), then changes Stripe,
//   and only then saves the details and the changes list and takes the lock off, in one
//   step. So the list never shows a change Stripe does not have. Anyone else who finds the
//   lock waits a moment; a lock left by a copy that stopped half-way runs out by itself.
const LOCK_SECONDS = 60;
const LOCK_WAIT_MS = 1200;
const LOCK_TRIES = 5;
const queues = new Map();
function oneAtATime(key, fn) {
  const before = queues.get(key) || Promise.resolve();
  const run = before.then(() => fn());
  const tail = run.catch(() => {});
  queues.set(key, tail);
  tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}

const sameList = (a, b) => a.length === b.length && a.every((m, i) => m.name === b[i].name && m.relationship === b[i].relationship);

// Makes one change to an account (see above). plan(data, members) works out the change
// from the record (plain values) and the family members at Stripe now, and returns
// { now, fields, entries, members, stripeName, fullName }: the record's fields to save,
// the new entries for its changes list, the new family members (or null when they stay
// the same), and the name for the Stripe customer (or null). Returns
// { changed, plan, changes } with the whole changes list for the pages.
async function changeAccount(mode, who, plan) {
  return oneAtATime(who.uid, async () => {
    for (let attempt = 1; attempt <= LOCK_TRIES; attempt += 1) {
      const record = await readRecord(who.uid);
      if (!record) throw httpError(404, NO_RECORD);
      const lock = record.data.editLock;
      if (lock && Date.parse(lock.until) > Date.now()) { // another copy is saving this account
        await sleep(LOCK_WAIT_MS);
        continue;
      }
      const user = who.email ? who : { uid: who.uid, email: cleanEmail(record.data.email) };
      const customer = user.email ? await findCustomer(mode, user, false) : null;
      const p = plan(record.data, membersOn(customer));
      const before = Array.isArray(record.data.changes) ? record.data.changes : [];
      if (!p.entries.length) return { changed: false, plan: p, changes: changesView(before) };
      const after = changesView([...before, ...p.entries]).slice(-MAX_CHANGES);

      if (!p.members) { // only the record changes
        try {
          await writeRecord(who.uid, {
            updateTime: record.updateTime,
            set: Object.assign({}, p.fields, { changedAt: p.now }),
            typed: { changes: changesWith(record.raw, p.entries) }
          });
        } catch (err) {
          if (err.firestore === 'FAILED_PRECONDITION') continue;
          throw err;
        }
        if (p.stripeName && customer) { // the name Stripe's emails use (the site shows the record's)
          await stripe(mode, 'POST', `/customers/${customer.id}`, { name: p.stripeName })
            .catch((e) => console.error(`account ${who.uid}: name not changed at Stripe:`, e.message));
        }
        return { changed: true, plan: p, changes: after };
      }

      // Family members change: lock, change Stripe, then save the rest and unlock.
      const lockId = crypto.randomBytes(9).toString('hex');
      let lockedAt;
      try {
        lockedAt = await writeRecord(who.uid, {
          updateTime: record.updateTime,
          set: { editLock: { id: lockId, until: new Date(Date.now() + LOCK_SECONDS * 1000) } }
        });
      } catch (err) {
        if (err.firestore === 'FAILED_PRECONDITION') continue;
        throw err;
      }
      try {
        await saveMembers(mode, user, customer, p.members, p.stripeName || (customer ? null : p.fullName));
      } catch (err) {
        // A timeout can hide a change Stripe did make: look before giving up.
        const check = await findCustomer(mode, user, false).catch(() => null);
        if (!check || !sameList(membersOn(check), p.members)) {
          await unlock(who.uid, lockId);
          throw err;
        }
      }
      await finish(who.uid, lockId, lockedAt, record.raw, p);
      return { changed: true, plan: p, changes: after };
    }
    throw httpError(409, BUSY);
  });
}

// After Stripe has the change: the record's fields and changes list, and the lock off, in
// one step. If the record changed meanwhile (for example they paused their account on
// another device), it reads it again and saves on top of that.
async function finish(uid, lockId, updateTime, raw, p) {
  let base = updateTime;
  let rawNow = raw;
  let mine = true;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await writeRecord(uid, {
        updateTime: base,
        set: Object.assign({}, p.fields, { changedAt: p.now }),
        typed: { changes: changesWith(rawNow, p.entries) },
        remove: mine ? ['editLock'] : []
      });
      return;
    } catch (err) {
      if (err.firestore !== 'FAILED_PRECONDITION' || attempt >= 4) {
        console.error(`account ${uid}: Stripe has the change but the record could not be saved:`, err.message, JSON.stringify(p.entries));
        throw err;
      }
      const again = await readRecord(uid);
      if (!again) throw httpError(404, NO_RECORD);
      base = again.updateTime;
      rawNow = again.raw;
      mine = !!(again.data.editLock && again.data.editLock.id === lockId);
    }
  }
}

// Takes our lock off (only ours), when the change could not be made.
async function unlock(uid, lockId) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const record = await readRecord(uid);
      if (!record || !record.data.editLock || record.data.editLock.id !== lockId) return;
      await writeRecord(uid, { updateTime: record.updateTime, remove: ['editLock'] });
      return;
    } catch (err) {
      if (err.firestore !== 'FAILED_PRECONDITION') {
        console.error(`account ${uid}: could not take the lock off (it runs out by itself):`, err.message);
        return;
      }
    }
  }
}

// My Account > Edit my details. The page sends everything as it should be: firstName,
// lastName, phone, dob (YYYY-MM-DD) and members, with seen, the family members it showed
// them. If those changed in the meantime (another device, or the administrator), nothing
// is saved (409). A field left out stays as it is. Nothing else on the record (the join
// date, status, email) is ever changed here.
// Names can't be changed once saved, theirs or a family member's (400, nothing saved):
// they can add someone new or take someone off, but not rename anyone. Only a name that
// was never saved can be filled in.
async function saveAccount(mode, req) {
  const user = await requireUser(req);
  if (tooMany(`account:${user.uid}`, 20, 10 * 60 * 1000)) {
    throw httpError(429, 'Too many changes in a short time. Please wait a few minutes and try again.');
  }
  const body = req.body || {};
  const want = {};
  if (body.firstName !== undefined) want.firstName = nameFrom(body.firstName);
  if (body.lastName !== undefined) want.lastName = nameFrom(body.lastName);
  if (body.phone !== undefined) want.phone = phoneFrom(body.phone);
  if (body.dob !== undefined) want.dob = dobFrom(body.dob);
  const wanted = body.members === undefined ? null : membersWanted(body.members);

  const out = await changeAccount(mode, user, (was, current) => {
    if (wanted && !sameMembers(body.seen, current)) throw httpError(409, CONFLICT);
    const now = new Date();
    const fields = {};
    const entries = [];
    const oldFirst = textOf(was.firstName, 100);
    const oldLast = textOf(was.lastName, 100);
    const first = want.firstName !== undefined ? want.firstName : oldFirst;
    const last = want.lastName !== undefined ? want.lastName : oldLast;
    if ((oldFirst && first !== oldFirst) || (oldLast && last !== oldLast)) throw httpError(400, NAME_LOCKED);
    (wanted || []).forEach((w) => {
      const old = w.from ? current[w.from - 2] : null;
      if (old && old.name && old.name !== w.name) throw httpError(400, NAME_LOCKED);
    });
    const nameChanged = first !== oldFirst || last !== oldLast;
    if (first !== oldFirst) fields.firstName = first;
    if (last !== oldLast) fields.lastName = last;
    if (nameChanged) entries.push({ at: now, by: 'self', type: 'name', from: fullNameOf(oldFirst, oldLast), to: fullNameOf(first, last) });
    const oldPhone = typeof was.phone === 'string' ? was.phone : '';
    if (want.phone !== undefined && want.phone !== cleanText(oldPhone, 30)) {
      fields.phone = want.phone;
      entries.push({ at: now, by: 'self', type: 'phone', from: oldPhone, to: want.phone });
    }
    const oldDob = typeof was.dob === 'string' ? was.dob : '';
    if (want.dob !== undefined && want.dob !== oldDob) {
      fields.dob = want.dob;
      entries.push({ at: now, by: 'self', type: 'dob', from: oldDob, to: want.dob });
    }
    const members = wanted ? memberChanges(current, wanted, now, mode, 'self') : { next: current, entries: [] };
    entries.push(...members.entries);
    return {
      now,
      fields,
      entries,
      members: members.entries.length ? members.next : null,
      list: members.next,
      stripeName: nameChanged ? fullNameOf(first, last) : null,
      fullName: fullNameOf(first, last),
      profile: { firstName: first, lastName: last, phone: fields.phone || oldPhone, dob: fields.dob || oldDob }
    };
  });
  return {
    changed: out.changed,
    profile: out.plan.profile,
    people: out.plan.list.length + 1,
    members: out.plan.list,
    changes: out.changes
  };
}

// Admin page > People > Remove: takes one person off a contributor's account. person is
// their number on the account (2, 3, ...), and name must still match, so the wrong person
// is never taken off if the list changed in the meantime.
async function adminRemoveMember(mode, req) {
  await requireAdmin(req);
  const body = req.body || {};
  const uid = typeof body.uid === 'string' ? body.uid : '';
  const person = body.person;
  if (!UID_OK.test(uid) || !Number.isInteger(person) || person < 2 || person > MAX_PEOPLE) {
    throw httpError(400, 'Missing contributor or person.');
  }
  const name = textOf(body.name, 100);
  const out = await changeAccount(mode, { uid, email: '' }, (was, current) => {
    const gone = current[person - 2];
    if (!gone || gone.name !== name) {
      throw httpError(409, 'That person is no longer on this account. Please refresh the page and try again.');
    }
    const now = new Date();
    const next = current.filter((_, i) => i !== person - 2);
    return {
      now,
      fields: {},
      entries: [{ at: now, by: 'admin', type: 'member_removed', person, name: gone.name, relationship: gone.relationship, mode }],
      members: next,
      list: next,
      stripeName: null,
      fullName: fullNameOf(textOf(was.firstName, 100), textOf(was.lastName, 100))
    };
  });
  return { people: out.plan.list.length + 1, members: out.plan.list, changes: out.changes };
}

// Removes a contributor completely: their saved cards (their Stripe customer), their log-in and
// their record (name, contact details, family members). Only for accounts that are On hold or
// Withdrawn, and only by the admin. Past payments stay in Stripe as financial records.
async function adminDeleteContributor(mode, req) {
  const admin = await requireAdmin(req);
  const body = req.body || {};
  const uid = typeof body.uid === 'string' ? body.uid : '';
  if (!UID_OK.test(uid)) throw httpError(400, 'Missing contributor.');
  if (body.confirm !== 'DELETE') throw httpError(400, 'Please type DELETE to confirm.');
  if (uid === admin.uid) throw httpError(400, 'You cannot delete the admin account.');
  let record = null;
  try {
    const d = await firestore('GET', `/contributors/${uid}`);
    record = fieldsOf(d.fields);
  } catch (err) {
    if (err.status !== 404) throw err;
  }
  if (record && record.status !== 'Withdrawn' && record.status !== 'On hold') {
    throw httpError(409, 'Only accounts that are On hold or Withdrawn can be deleted. Change the status first.');
  }
  const done = { cards: 0, login: false, record: false };
  // 1) Saved cards: delete their Stripe customer in every mode that is set up.
  for (const m of ['live', 'test']) {
    if (!modeReady(m)) continue;
    const found = await stripe(m, 'GET', '/customers/search', { query: `metadata['firebaseUID']:'${uid}'`, limit: 20 });
    for (const c of found.data) {
      await stripe(m, 'DELETE', `/customers/${c.id}`);
      done.cards += 1;
    }
  }
  // 2) Their log-in (Firebase Authentication).
  try {
    const token = await googleAccessToken();
    const res = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/accounts:delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ localId: uid })
    });
    const data = await res.json().catch(() => ({}));
    const msg = (data.error && data.error.message) || '';
    done.login = res.ok || msg === 'USER_NOT_FOUND';
    if (!done.login) console.error(`delete ${uid}: log-in not deleted:`, res.status, msg);
  } catch (err) {
    console.error(`delete ${uid}: log-in not deleted:`, err.message);
  }
  // 3) Their record, last, so a failed step above can be retried from the admin page.
  if (record) await firestore('DELETE', `/contributors/${uid}`);
  done.record = true;
  return done;
}

// ---- workers' log-ins -------------------------------------------------
// A worker's log-in is an ordinary Firebase log-in that this server has marked with
// { worker: true }. Only this server can add that mark. The Firestore rules give it no
// access to contributor records; all it can get is the names and totals from GET /worker/overview.

const WORKERS_DOWN = 'Could not reach the log-in system just now. Please try again in a few minutes.';

async function identity(method, path, body) {
  const token = await googleAccessToken();
  let res;
  try {
    res = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/accounts${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
  } catch (_) {
    throw httpError(503, WORKERS_DOWN);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = String((data.error && data.error.message) || res.status);
    console.error(`log-ins ${method} ${path || '/'}:`, res.status, reason);
    if (/^(EMAIL_EXISTS|DUPLICATE_EMAIL)/.test(reason)) {
      throw httpError(409, 'That email already has a log-in on the site. Please use a different email for your team.');
    }
    if (/^(WEAK_PASSWORD|PASSWORD_DOES_NOT_MEET)/.test(reason)) throw httpError(400, 'Please choose a stronger password.');
    if (/^INVALID_EMAIL/.test(reason)) throw httpError(400, 'Please enter a valid email address.');
    throw httpError(502, WORKERS_DOWN);
  }
  return data;
}

function isWorker(account) {
  if (!account || account.disabled) return false;
  try {
    return JSON.parse(account.customAttributes || '{}').worker === true;
  } catch (_) {
    return false;
  }
}

async function findLogin(uid) {
  const data = await identity('POST', ':lookup', { localId: [uid] });
  return (data.users && data.users[0]) || null;
}

function workerPassword(value) {
  const password = typeof value === 'string' ? value : '';
  if (password.length < 8 || password.length > 128) throw httpError(400, 'Please use a password of 8 to 128 characters.');
  return password;
}

// The worker log-in an admin request is about. Refuses anyone else's log-in, so these
// routes can never touch a contributor or the administrator.
async function workerFrom(body) {
  const uid = body && typeof body.uid === 'string' ? body.uid : '';
  if (!UID_OK.test(uid)) throw httpError(400, 'Missing team log-in.');
  const account = await findLogin(uid);
  if (!isWorker(account)) throw httpError(404, 'That team log-in was not found.');
  return account;
}

async function adminWorkers(_mode, req) {
  await requireAdmin(req);
  const workers = [];
  let next = '';
  do {
    const page = await identity('GET', `:batchGet?maxResults=1000${next ? `&nextPageToken=${encodeURIComponent(next)}` : ''}`);
    for (const u of page.users || []) {
      if (isWorker(u)) {
        workers.push({ uid: u.localId, email: u.email || '', createdAt: Number(u.createdAt) || 0, lastLoginAt: Number(u.lastLoginAt) || 0 });
      }
    }
    next = page.nextPageToken || '';
  } while (next);
  workers.sort((a, b) => a.createdAt - b.createdAt);
  return { workers };
}

async function adminAddWorker(_mode, req) {
  await requireAdmin(req);
  const body = req.body || {};
  const email = cleanEmail(body.email);
  if (!email) throw httpError(400, 'Please enter a valid email address.');
  if (email === ADMIN_EMAIL) throw httpError(400, 'That is the admin email. Please use a different email for your team.');
  const password = workerPassword(body.password);
  const made = await identity('POST', '', { email, password });
  if (!made.localId) throw httpError(502, WORKERS_DOWN);
  try {
    await identity('POST', ':update', { localId: made.localId, customAttributes: JSON.stringify({ worker: true }) });
  } catch (err) {
    // Don't leave a half-made log-in behind, or the email could not be used again.
    await identity('POST', ':delete', { localId: made.localId }).catch(() => {});
    throw err;
  }
  return { uid: made.localId, email };
}

async function adminWorkerPassword(_mode, req) {
  await requireAdmin(req);
  const password = workerPassword((req.body || {}).password);
  const account = await workerFrom(req.body);
  await identity('POST', ':update', { localId: account.localId, password });
  return { email: account.email || '' };
}

async function adminRemoveWorker(_mode, req) {
  await requireAdmin(req);
  const account = await workerFrom(req.body);
  await identity('POST', ':delete', { localId: account.localId });
  return { email: account.email || '' };
}

// Every contributor's Stripe customer, by Firebase login id. Only reads: unlike
// contributorCards, it never looks at or changes saved cards.
async function householdCustomers(mode) {
  const byUid = {};
  let startingAfter;
  for (let page = 0; page < 20; page += 1) {
    const list = await stripe(mode, 'GET', '/customers', { limit: 100, starting_after: startingAfter });
    for (const customer of list.data) {
      const uid = customer.metadata && customer.metadata.firebaseUID;
      if (!uid) continue;
      // If someone has two, use the one with a card, the same as the admin page.
      const hasCard = !!(customer.invoice_settings && customer.invoice_settings.default_payment_method);
      if (hasCard || !byUid[uid]) byUid[uid] = customer;
    }
    if (!list.has_more || !list.data.length) break;
    startingAfter = list.data[list.data.length - 1].id;
  }
  return byUid;
}

// The names on each account (the contributor and their family) and the totals. Nothing
// else is sent: no contact details, dates of birth, relationships, cards or payments.
// People who withdrew are not members anymore, so they are left out. The log-in is looked
// up each time, so removing a worker shuts them out straight away.
async function workerOverview(_mode, req) {
  const user = await requireUser(req);
  if (tooMany(`worker:${user.uid}`, 60, 10 * 60 * 1000)) throw httpError(429, 'Please wait a few minutes and try again.');
  if (!isWorker(await findLogin(user.uid))) throw httpError(403, 'This log-in is not a team log-in.');
  const rows = await firestore('POST', ':runQuery', {
    structuredQuery: {
      from: [{ collectionId: 'contributors' }],
      select: { fields: [{ fieldPath: 'firstName' }, { fieldPath: 'lastName' }, { fieldPath: 'status' }] }
    }
  });
  const customers = await householdCustomers('live');
  const accounts = (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.document)
    .map((row) => ({ uid: String(row.document.name || '').split('/').pop(), ...fieldsOf(row.document.fields) }))
    .filter((c) => c.status !== 'Withdrawn')
    .map((c) => {
      const members = membersOn(customers[c.uid]).map((m) => m.name);
      return { name: cleanText([c.firstName, c.lastName].filter(Boolean).join(' '), 200) || '(no name)', members };
    })
    .sort((x, y) => x.name.localeCompare(y.name, 'en', { sensitivity: 'base' }));
  return {
    people: accounts.reduce((n, a) => n + 1 + a.members.length, 0),
    accounts,
    // For a copy of the team page opened before family names were added.
    total: accounts.length,
    names: accounts.map((a) => a.name)
  };
}

const ROUTES = {
  'GET /admin/workers': adminWorkers,
  'POST /admin/workers': adminAddWorker,
  'POST /admin/workers/password': adminWorkerPassword,
  'POST /admin/workers/remove': adminRemoveWorker,
  'GET /worker/overview': workerOverview,
  'POST /account': saveAccount,
  'POST /admin/remove-member': adminRemoveMember,
  'POST /admin/delete-contributor': adminDeleteContributor,
  'POST /donate': startDonation,
  'POST /donate/done': finishDonation,
  'POST /card': startCardStep,
  'POST /card/done': finishCardStep,
  'GET /card': cardStatus,
  'POST /share/pay': startSharePayment,
  'POST /share/done': finishSharePayment,
  'GET /admin/cards': adminCards,
  'POST /admin/charge-shares': chargeShares,
  'GET /admin/owed': adminOwed,
  'GET /admin/donations': adminDonations,
  'POST /admin/donations/clear': adminClearDonations,
  'POST /admin/test-email': adminTestEmail,
  'POST /admin/run-reminders': adminRunReminders,
  'POST /tasks/reminders': scheduledReminders,
  'POST /report': submitReport
};
// Routes that don't use a payment mode (reminders run both modes at once).
const NO_MODE = new Set(['POST /tasks/reminders', 'POST /report', 'GET /admin/workers', 'POST /admin/workers',
  'POST /admin/workers/password', 'POST /admin/workers/remove', 'GET /worker/overview']);

async function handler(req, res) {
  const origin = (req.get && req.get('origin')) || '';
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.set('Access-Control-Max-Age', '3600');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).send('');
    return;
  }
  res.set('Cache-Control', 'no-store');
  const path = String(req.path || '/').replace(/\/+$/, '') || '/';
  const name = `${req.method} ${path}`;
  const route = ROUTES[name];
  if (!route) {
    res.status(404).json({ error: 'Not found.' });
    return;
  }
  try {
    const mode = NO_MODE.has(name) ? null : modeOf(req);
    res.status(200).json(await route(mode, req));
  } catch (err) {
    const status = err.status || 500;
    if (!err.expose) console.error(`${req.method} ${path}:`, err.message);
    res.status(status).json({ error: err.expose ? err.message : 'Something went wrong on our side. Please try again.' });
  }
}

exports.stripeApi = handler;
// For tests.
exports._internals = {
  withFee, creditFrom, creditToUse, dueStep, shareEmail, caseIdFor, memberReason, peopleOn, householdSizeFrom, MAX_PEOPLE,
  householdMembersFrom, membersOn, memberMetadata, RELATIONSHIPS,
  phoneFrom, dobFrom, membersWanted, sameMembers, memberChanges, fromValue, toValue, changesView, MAX_CHANGES,
  resetGoogleToken: () => { googleToken = null; },
  resetLimits: () => hits.clear()
};
try {
  // Registers the function when running on Google Cloud.
  require('@google-cloud/functions-framework').http('stripeApi', handler);
} catch (_) {
  // Not installed (for example in local tests); exports.stripeApi still works.
}
