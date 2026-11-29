/**
 * Home Church, the thing that actually sends the notification.
 *
 * WHAT THIS REPLACES. Nothing. That is the point. Until this existed the three
 * switches in Profile wrote a boolean to localStorage and the church had no
 * way to reach a phone at all. `device_tokens` had zero rows and no reader.
 *
 * WHO CALLS IT. pg_cron, hourly, through `public.hc_push_tick()` in migration
 * 0012. The tick decides in America/Chicago local time whether the current
 * hour is one we send in, and calls `hc_send_push(topic)`, which posts here.
 * Since 0089 the new guide goes out at 1pm Sunday if it was posted before
 * noon, and at 8am Monday otherwise.
 * You can also call it by hand for a test, which is the only sane way to prove
 * push works before a Monday arrives.
 *
 * Two other things call it now, both through the same `hc_send_push`. An admin
 * tapping Notify on an announcement, since 0027. And the newsletter intake at
 * the end of a parse, since 0043, for the two review topics that tell the
 * admins their queue has something in it. Since 0092 a third: the Instagram
 * watch, telling the admins the rail has been stuck for six hours, and when
 * it is working again. Since 0096 a fourth: the last step of /new-podcast,
 * through hc_announce_new_sermon, saying Sunday's message can be listened to.
 *
 * THE TWO REVIEW TOPICS ARE ADDRESSED DIFFERENTLY from everything else here,
 * and it is the one thing in this file worth reading before changing it. They
 * go to the phones of people who are admins right now, established from
 * profiles on every send, rather than to whoever asked. See ADMIN_ONLY below
 * and the header of migration 0043 for why that is a line this project was
 * reluctant to cross.
 *
 * WHY verify_jwt IS OFF, and why that is not careless. This is invoked by the
 * database, which has no user session to present. The alternative is storing a
 * service role key in Postgres so it can mint a bearer token, and that key
 * bypasses row level security on every table in the project. Instead the caller
 * proves itself with a dedicated shared secret that can do exactly one thing:
 * cause a notification to be sent. Compared in constant time below. A leak
 * costs you spam, not your database.
 *
 * WHAT IT NEEDS BEFORE IT WORKS. Five secrets, set on this function in the
 * dashboard under Edge Functions -> send-push -> Secrets:
 *
 *   HC_PUSH_CRON_SECRET  must equal the vault secret 0012 generated
 *   APNS_KEY_ID          the 10 character Key ID of your .p8
 *   APNS_TEAM_ID         the 10 character Apple Developer Team ID
 *   APNS_PRIVATE_KEY     the entire .p8 file, BEGIN and END lines included
 *   APNS_BUNDLE_ID       com.homechurchnola.app
 *
 * And optionally APNS_HOST, which defaults to Apple's production gateway.
 * A build run from Xcode onto your own phone is a *development* build and
 * registers against the sandbox gateway; TestFlight and the App Store are
 * production. Sending a production token to sandbox, or the reverse, fails with
 * BadDeviceToken and looks exactly like a bug in your code. It is not. It is
 * this. See LAUNCH_TODO.md.
 *
 * Since the review pushes, a token APNS_HOST refuses as BadDeviceToken is
 * tried once on the other gateway before anything is given up on. See
 * sendEitherGateway() for the phone that made that necessary.
 *
 * ANDROID goes through Firebase Cloud Messaging instead, chosen per phone by
 * device_tokens.platform. It needs one more secret:
 *
 *   FCM_SERVICE_ACCOUNT  the entire service account JSON file Firebase gives
 *                        you under Project settings -> Service accounts ->
 *                        Generate new private key, pasted as it is
 *
 * Each side needs only its own secrets. A send with no Android phones in it
 * never reads FCM_SERVICE_ACCOUNT, so Apple delivery works exactly as it did
 * before the secret existed, and a missing Firebase secret fails the Android
 * phones in push_log without holding up the iPhones. PLAY_COMPLIANCE.md
 * section 8.
 *
 * DEPLOY
 *   supabase functions deploy send-push --no-verify-jwt
 */

import { createClient } from 'jsr:@supabase/supabase-js@2';

type Topic =
  | 'new_guide'
  | 'sunday_reminder'
  | 'group_day'
  | 'test'
  | 'announcement'
  | 'announcement_review'
  | 'event_review'
  | 'banner'
  | 'cafe_ready'
  | 'instagram_sync'
  | 'new_sermon'
  | 'approved_batch';

const TOPIC_COLUMN: Record<Topic, string | null> = {
  new_guide: 'wants_new_guide',
  sunday_reminder: 'wants_sunday_reminder',
  group_day: 'wants_group_day',
  announcement: 'wants_announcements',
  announcement_review: 'wants_announcement_review',
  event_review: 'wants_event_review',
  test: null, // a test goes to every active phone, on purpose
  // The pinned banner, when an admin ticks "Notify everyone" beside Save. It
  // is the church saying everybody needs to know this, so it goes to every
  // active phone as well. See migration 0078.
  banner: null,
  // One phone: the one the cafe order was placed from. See ONE_PHONE below.
  cafe_ready: null,
  // The Instagram rail has stopped, or started again. Every admin phone, and
  // no switch of its own: it is rare, it is about the app rather than the
  // church, and the admins are who can do something about it. Migration 0092.
  instagram_sync: null,
  // The sermon audio is up. Off unless somebody turned it on, unlike every
  // switch above it. Migration 0096.
  new_sermon: 'wants_new_sermon',
  // What an admin just approved out of the newsletter queue, announcements
  // and dates together, one notification per sitting. The Announcements
  // switch decides, for dates too: members have no separate calendar switch,
  // and a date from the newsletter is an announcement with a day on it.
  // Migration 0098.
  approved_batch: 'wants_announcements',
};

/* The topic that goes to exactly one phone, named by the row it is about.
 *
 * A Happy Lion Cafe order carries the token of the phone it was placed from,
 * and "your coffee's ready" is for that phone and no other. The token is
 * still looked up in device_tokens and has to be active there, so a phone
 * that has since turned notifications off, or that APNs has retired, is not
 * written to just because an order remembers it. See migration 0085.
 */
const ONE_PHONE: ReadonlySet<Topic> = new Set<Topic>(['cafe_ready']);

/* The two topics that go to some phones rather than to all of them.
 *
 * Every other topic here is addressed to a preference: whoever asked for it
 * gets it, and the church never learns whose phone that is. These two are
 * addressed to a role, because what they say is "there is something in the
 * queue only you can decide", and the queue holds words the church has not
 * published yet.
 *
 * Which is why the switch is not the check. `wants_announcement_review` is a
 * preference and preferences can only ever narrow this: the identity comes
 * first, and it is re-established from profiles on every single send rather
 * than trusted from device_tokens. The recipient query in main() is where that
 * happens, and the comment above it says what it buys.
 */
const ADMIN_ONLY: ReadonlySet<Topic> = new Set<Topic>([
  'announcement_review',
  'event_review',
  // Since 0092: the Instagram sync saying it is stuck. Addressed the same way
  // and for the same reason, re-established from profiles on every send.
  'instagram_sync',
]);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/* Constant time string compare. A plain === leaks the length of the matching
   prefix through timing, which is a silly way to lose a secret that only
   protects a notification, but it costs four lines to not do it. */
function secretsMatch(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ------------------------------------------------------------ APNs auth
   Apple wants a JWT signed ES256 with the .p8 key, and it is happy to reuse
   one for up to an hour. We mint one per invocation, which is well inside
   Apple's rate limit on token creation and saves caching anything.
   ---------------------------------------------------------------------- */

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToDer(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(body);
  const der = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) der[i] = binary.charCodeAt(i);
  return der;
}

async function apnsToken(keyId: string, teamId: string, privateKeyPem: string): Promise<string> {
  const header = { alg: 'ES256', kid: keyId };
  const claims = { iss: teamId, iat: Math.floor(Date.now() / 1000) };
  const encoder = new TextEncoder();

  const signingInput =
    base64url(encoder.encode(JSON.stringify(header))) + '.' +
    base64url(encoder.encode(JSON.stringify(claims)));

  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(privateKeyPem),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );

  // WebCrypto returns the raw r||s pair, which is exactly what JWS ES256
  // wants. No DER unwrapping, unlike most Node examples you will find.
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, encoder.encode(signingInput)),
  );

  return signingInput + '.' + base64url(signature);
}

/* ------------------------------------------------------------- FCM auth
   Google wants an OAuth access token, which we get by signing a JWT RS256
   with the service account's private key and trading it at Google's token
   endpoint. Good for an hour; one per invocation, like the APNs one.
   ---------------------------------------------------------------------- */

async function fcmAccessToken(account: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: account.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: account.token_uri,
    iat: now,
    exp: now + 3600,
  };
  const encoder = new TextEncoder();

  const signingInput =
    base64url(encoder.encode(JSON.stringify(header))) + '.' +
    base64url(encoder.encode(JSON.stringify(claims)));

  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(account.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(signingInput)),
  );

  const res = await fetch(account.token_uri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: signingInput + '.' + base64url(signature),
    }),
  });
  const detail = await res.text();
  if (!res.ok) throw new Error(`Google refused the token request: ${res.status} ${detail.slice(0, 200)}`);
  const token = JSON.parse(detail)?.access_token;
  if (typeof token !== 'string' || !token) throw new Error('Google answered without an access token.');
  return token;
}

/* @@ fcm:start */
interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri: string;
}

/* FCM_SERVICE_ACCOUNT as pasted, or a sentence saying what is wrong with it.
   The usual mistakes are pasting google-services.json instead (the app's
   file, which has no private key), or only part of the file. */
function parseServiceAccount(raw: string | undefined): ServiceAccount | string {
  if (!raw || !raw.trim()) return 'FCM_SERVICE_ACCOUNT is not set.';
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 'FCM_SERVICE_ACCOUNT is not JSON. Paste the whole file, braces included.';
  }
  if (parsed && typeof parsed === 'object' && 'project_info' in parsed) {
    return 'FCM_SERVICE_ACCOUNT holds google-services.json. It needs the service account key instead.';
  }
  const missing = ['project_id', 'client_email', 'private_key']
    .filter((k) => typeof parsed?.[k] !== 'string' || !(parsed[k] as string).trim());
  if (missing.length) return `FCM_SERVICE_ACCOUNT is missing ${missing.join(', ')}.`;
  return {
    project_id: parsed.project_id as string,
    client_email: parsed.client_email as string,
    // A dashboard paste can turn the file's \n escapes into literal ones.
    private_key: (parsed.private_key as string).replace(/\\n/g, '\n'),
    token_uri: typeof parsed.token_uri === 'string' && parsed.token_uri
      ? parsed.token_uri : 'https://oauth2.googleapis.com/token',
  };
}

/* The same notification sendOne() gives Apple, in Firebase's words.
 *
 *   tag            what apns-collapse-id does: a second send with the same
 *                  one replaces the first in the notification shade.
 *   collapse_key   the same for messages still waiting on a phone that is off.
 *   ttl            apns-expiration's six hours.
 *   channel_id     the channel js/native.js makes. A phone on a build from
 *                  before the channel existed falls back to Firebase's own.
 */
function fcmMessage(
  token: string,
  note: { title: string; body: string; open?: { v: string; id?: string } },
  topic: string,
  collapseId: string,
) {
  // Where a tap should land, flat, because Firebase data values are strings.
  // An Android build from before the tap listener ignores both keys.
  const data: Record<string, string> = { topic };
  if (note.open?.v) {
    data.v = note.open.v;
    if (note.open.id) data.id = note.open.id;
  }
  return {
    message: {
      token,
      notification: { title: note.title, body: note.body },
      data,
      android: {
        priority: 'HIGH',
        ttl: '21600s',
        collapse_key: collapseId,
        notification: { tag: collapseId, channel_id: 'church', sound: 'default' },
      },
    },
  };
}

/* What a Firebase answer means for the token. Retired only when Firebase
 * says the token itself is no good:
 *
 *   UNREGISTERED          the app was uninstalled, or the token was replaced
 *   SENDER_ID_MISMATCH    a token from some other Firebase project
 *   INVALID_ARGUMENT      only when the message is about the registration
 *                         token. The same code covers a malformed message,
 *                         which is our bug, not the phone's, and retiring
 *                         every Android phone over it would be a disaster.
 *
 * Everything else (quota, Google having a bad minute) leaves it alone.
 */
function fcmOutcome(status: number, detail: string) {
  if (status >= 200 && status < 300) return { ok: true, retire: false };
  let code = '';
  let message = detail;
  try {
    const err = JSON.parse(detail)?.error ?? {};
    message = err.message ?? detail;
    const fcm = (err.details ?? []).find((d: { errorCode?: string }) => d && d.errorCode);
    code = fcm?.errorCode ?? err.status ?? '';
  } catch { /* not json */ }
  const retire = code === 'UNREGISTERED' ||
    code === 'SENDER_ID_MISMATCH' ||
    (code === 'INVALID_ARGUMENT' && /registration token/i.test(message));
  return { ok: false, retire, reason: `FCM ${status} ${code || message}`.slice(0, 200) };
}
/* @@ fcm:end */

/* ---------------------------------------------------------- the message
   Written here rather than in the database because the copy is part of the
   product, and because a notification that says something different from the
   switch that asked for it is worse than no notification.
   ---------------------------------------------------------------------- */

interface Note {
  title: string;
  body: string;
  // new_guide only: the guides this send covers, stamped push_announced_at
  // once it has gone out so the next send does not announce them again.
  guideIds?: string[];
  // approved_batch only: which wording family this used, moved on by one
  // after a real send so the next one takes the next wording. See 0098.
  turnKey?: string;
  // Where a tap opens, in a build that listens for taps (js/native.js
  // onPushTapped): an announcement's own page, a date on the calendar, or
  // Home, and since topicOpen() below, a page for every topic. Left out, a
  // tap simply opens the app, as it always has.
  open?: { v: string; id?: string };
}

/* @@ topic-open:start */
/* Where a tap lands for the topics whose page does not depend on which rows
   compose() read. The two that do, announcement and approved_batch, and
   new_guide, whose ref is a cutoff time rather than the guide, set `open`
   themselves and this is not asked.

   A build that does not know a place reads the tap as nowhere and opens the
   app as it always did (pushTarget in js/native.js answers null), so naming
   a new place here is safe for every version people have installed. */
function topicOpen(topic: string, ref: string | null): { v: string; id?: string } | undefined {
  switch (topic) {
    case 'test':
    case 'banner':
      // The pinned banner is drawn at the top of Home.
      return { v: 'home' };
    case 'sunday_reminder':
      // "See you tomorrow", with the times and the address: When & Where.
      return { v: 'when-where' };
    case 'group_day':
      // "The guide is ready when you are": this week's guide, which the
      // phone knows better than this does.
      return { v: 'guide' };
    case 'new_sermon':
      // The message is the latest one, the first thing on Sermons.
      return ref ? { v: 'listen', id: ref } : { v: 'listen' };
    case 'announcement_review':
    case 'event_review':
      // Both queues are on Admin's Announcements section.
      return { v: 'admin', id: 'announcements' };
    case 'cafe_ready':
      // The order's own ticket, the page that says "ready".
      return ref ? { v: 'cafe', id: ref } : undefined;
    case 'instagram_sync':
      // The rail it is about, on Connect.
      return { v: 'connect' };
    default:
      return undefined;
  }
}
/* @@ topic-open:end */

/* @@ guide-note:start */
/* The new guide notice, worded for a glance at the lock screen. A greeting
   that fits the moment it lands (1pm Sunday, or 8am Monday), then the one
   fact: the guide for who preached, and when, is live. Never the sermon's
   working title, which is still a guess until Tuesday. */
function guideGreeting(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', weekday: 'short', hour: 'numeric', hour12: false,
  }).formatToParts(now);
  const weekday = parts.find((p) => p.type === 'weekday')?.value;
  const hour = Number(parts.find((p) => p.type === 'hour')?.value);
  if (weekday === 'Sun') return 'Happy Sunday!';
  if (hour < 12) return 'Good morning!';
  return 'Hi there!';
}

/* The body names who preached and when, in the church's own words (November
   29, 2026): "The sermon guide for Briana's sermon this morning is live in
   the app". On the Sunday it is "this morning", on the Monday 8am send it is
   "yesterday", and any later "on Sunday". No name, or no date, and it says
   less rather than guessing. No full stop, as the church wrote it. */
function guideWhen(preachedOn: string | null, now: Date): string | null {
  if (!preachedOn || !/^\d{4}-\d{2}-\d{2}$/.test(preachedOn)) return null;
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  const days = Math.round((Date.parse(today) - Date.parse(preachedOn)) / 86400000);
  if (days === 0) return 'this morning';
  if (days === 1) return 'yesterday';
  return 'on Sunday';
}

function guideBody(preacherShort: string | null, preachedOn: string | null, now: Date): string {
  const name = String(preacherShort ?? '').trim();
  const when = guideWhen(preachedOn, now);
  if (name) {
    return `The sermon guide for ${name}’s sermon${when ? ' ' + when : ''} is live in the app`;
  }
  if (when === 'this morning') return 'The sermon guide for this morning’s sermon is live in the app';
  if (when === 'yesterday') return 'The sermon guide for yesterday’s sermon is live in the app';
  return 'This week’s sermon guide is live in the app';
}
/* @@ guide-note:end */

/* @@ batch-note:start */
/* The approval notification, migration 0098. An admin clearing the
   newsletter queue answers Yes or More after each approval, and what they
   said yes to goes out as one notification: worded for the one thing when
   there is one, and for the batch when there are more.

   Three wordings for each, taken in turn (push_wording_turns), so the
   congregation does not read the same sentence every week. No emoji: the
   church asked for plain words. */

interface BatchItem { kind: string; row_id: string }
interface BatchAnnouncement { id: string; title: string; event_id?: string | null }
interface BatchEvent { id: string; title: string; starts_at: string; time_label?: string | null }
type Picked =
  | { kind: 'announcement'; row: BatchAnnouncement }
  | { kind: 'event'; row: BatchEvent };

const MONTH_TAIL = /,\s*((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?)\s*$/i;

/* "Homecoming Gala, October 29" is how /new-announcement and the newsletter
   intake title things: the thing, then its date. Split, so a sentence can
   put the date where it reads naturally, and so a list of names is not a
   list of commas. A title with no date on the end comes back whole. */
function splitDated(title: string): { name: string; date: string | null } {
  const flat = String(title ?? '').replace(/\s+/g, ' ').trim();
  const m = MONTH_TAIL.exec(flat);
  if (!m || m.index === 0) return { name: flat, date: null };
  return { name: flat.slice(0, m.index).trim(), date: m[1] };
}

function asSentence(text: string): string {
  const t = text.trim();
  return /[.!?…]$/.test(t) ? t : t + '.';
}

function clipTo(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;
}

/* "Thursday, October 29", in the church's own time. */
function eventDay(iso: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', weekday: 'long', month: 'long', day: 'numeric',
  }).format(new Date(iso));
}

/* "6 pm", "6:30 pm", or null when there is no time worth saying. A
   time_label wins, the way the calendar draws it, but only when it is a time:
   "Time to be announced" and "All three services" do not follow "at". A date
   at midnight church time is a date with no hour, not an event at midnight. */
function eventTime(row: BatchEvent): string | null {
  const label = String(row.time_label ?? '').trim();
  if (label) return /\d/.test(label) ? label : null;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit', hour12: true,
  }).formatToParts(new Date(row.starts_at));
  const hour = parts.find((p) => p.type === 'hour')?.value ?? '';
  const minute = parts.find((p) => p.type === 'minute')?.value ?? '00';
  const half = (parts.find((p) => p.type === 'dayPeriod')?.value ?? '').toLowerCase();
  if (!hour) return null;
  if (hour === '12' && minute === '00' && half === 'am') return null;
  return minute === '00' ? `${hour} ${half}` : `${hour}:${minute} ${half}`;
}

/* What the batch is about, in the order it was approved. An announcement and
   its own date are one thing to the congregation, so the date drops out when
   its announcement is there. Rows that are no longer up have already been
   left out of `announcements` and `events` by the caller. */
function pickBatch(
  items: BatchItem[],
  announcements: BatchAnnouncement[],
  events: BatchEvent[],
): Picked[] {
  const annById = new Map(announcements.map((a) => [a.id, a]));
  const evById = new Map(events.map((e) => [e.id, e]));
  const seen = new Set<string>();
  const coveredEvents = new Set<string>();

  for (const it of items) {
    const a = it.kind === 'announcement' ? annById.get(it.row_id) : undefined;
    if (a?.event_id) coveredEvents.add(a.event_id);
  }

  const out: Picked[] = [];
  for (const it of items) {
    const key = `${it.kind}:${it.row_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (it.kind === 'announcement') {
      const a = annById.get(it.row_id);
      if (a && String(a.title ?? '').trim()) out.push({ kind: 'announcement', row: a });
    } else if (it.kind === 'event') {
      const e = evById.get(it.row_id);
      if (e && !coveredEvents.has(e.id) && String(e.title ?? '').trim()) {
        out.push({ kind: 'event', row: e });
      }
    }
  }
  return out;
}

/* Where a tap on the approval notification opens, the way a tap on the
   card on Home would: one announcement opens its own page; one date opens
   the announcement it belongs to when there is one (`dateAnnouncementId`,
   looked up by the caller), and otherwise that day on the calendar; more than
   one thing opens Home, where they are the cards at the top. */
function approvalOpen(picked: Picked[], dateAnnouncementId: string | null): { v: string; id?: string } {
  if (picked.length !== 1) return { v: 'home' };
  const only = picked[0];
  if (only.kind === 'announcement') return { v: 'announcement', id: only.row.id };
  if (dateAnnouncementId) return { v: 'announcement', id: dateAnnouncementId };
  return { v: 'event', id: only.row.id };
}

/* Which wording family a batch belongs to, for push_wording_turns. */
function turnKeyFor(picked: Picked[]): string {
  if (picked.length > 1) return 'approved_batch';
  return picked[0]?.kind === 'event' ? 'approved_one_date' : 'approved_one_announcement';
}

function oneAnnouncementNote(title: string, turn: number): { title: string; body: string } {
  const flat = String(title).replace(/\s+/g, ' ').trim();
  const { name, date } = splitDated(flat);
  switch (((turn % 3) + 3) % 3) {
    case 0:
      return { title: 'Something new from Home Church',
               body: `${asSentence(flat)} Tap to see the details.` };
    case 1:
      return { title: 'Heads up!',
               body: date ? `${name} is coming ${date}. Take a look.`
                          : `${asSentence(flat)} Take a look.` };
    default:
      return { title: clipTo(flat, 60), body: 'Just posted. Tap for the details.' };
  }
}

function oneDateNote(row: BatchEvent, turn: number): { title: string; body: string } {
  const name = splitDated(row.title).name;
  const day = eventDay(row.starts_at);
  switch (((turn % 3) + 3) % 3) {
    case 0:
      return { title: 'Save the date', body: `${name} · ${day}. It’s on the calendar now.` };
    case 1:
      return { title: 'Mark your calendar', body: `${name} is ${day}. We’d love to see you there.` };
    default: {
      const time = eventTime(row);
      return { title: 'New on the calendar', body: `${name} · ${day}${time ? ` at ${time}` : ''}` };
    }
  }
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/* "3 new announcements and 2 dates on the calendar". */
function batchCounts(picked: Picked[]): string {
  const a = picked.filter((p) => p.kind === 'announcement').length;
  const e = picked.length - a;
  if (a && e) {
    return `${plural(a, 'new announcement', 'new announcements')} and ` +
      `${plural(e, 'date', 'dates')} on the calendar`;
  }
  if (a) return plural(a, 'new announcement', 'new announcements');
  return `${plural(e, 'new date', 'new dates')} on the calendar`;
}

/* "Holiday Market and Baby Blessing", or "Holiday Market, Baby Blessing and
   more". Announcements first: they are what Home shows. */
function batchNames(picked: Picked[]): string {
  const ordered = [
    ...picked.filter((p) => p.kind === 'announcement'),
    ...picked.filter((p) => p.kind === 'event'),
  ];
  const names = ordered.map((p) => splitDated(p.row.title).name);
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]}, ${names[1]} and more`;
}

function batchNote(picked: Picked[], turn: number, now: Date): { title: string; body: string } {
  const weekday = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', weekday: 'long',
  }).format(now);
  const counts = batchCounts(picked);
  const names = batchNames(picked);
  let note: { title: string; body: string };
  switch (((turn % 3) + 3) % 3) {
    case 0:
      note = { title: `Happy ${weekday}!`, body: `${counts}: ${names}.` };
      break;
    case 1:
      note = { title: 'Fresh from Home Church', body: `${names} just went up. ${counts}.` };
      break;
    default:
      note = { title: 'A few things to know', body: `${counts}. Tap to see what’s new.` };
  }
  return { title: note.title, body: clipTo(note.body, 178) };
}

function approvalNote(picked: Picked[], turn: number, now: Date): { title: string; body: string } | null {
  if (!picked.length) return null;
  if (picked.length > 1) return batchNote(picked, turn, now);
  const only = picked[0];
  const note = only.kind === 'announcement'
    ? oneAnnouncementNote(only.row.title, turn)
    : oneDateNote(only.row as BatchEvent, turn);
  return { title: note.title, body: clipTo(note.body, 178) };
}
/* @@ batch-note:end */

async function compose(
  topic: Topic,
  admin: ReturnType<typeof createClient>,
  ref: string | null,
): Promise<Note | null> {
  if (topic === 'test') {
    return { title: 'Home Church', body: 'This is a test. Push notifications are working.' };
  }

  if (topic === 'sunday_reminder') {
    const { data } = await admin
      .from('church_profile')
      .select('service_times, address_line1, address_city')
      .limit(1)
      .maybeSingle();

    const times: string[] = Array.isArray(data?.service_times) ? data!.service_times : [];
    const where = data?.address_line1 ? ` at ${data.address_line1}` : '';
    const when = times.length ? times.join(', ') : 'See you in the morning';

    return {
      title: 'See you tomorrow',
      body: times.length ? `${when}${where}.` : `Gathering tomorrow${where}.`,
    };
  }

  if (topic === 'new_guide') {
    /* Only announce a guide nobody has been told about yet. A send with no
       new guide should be silent, not a weekly lie.

       Two clocks call this (see migration 0089): Sunday at 1pm, passing the
       noon cutoff as `ref` so only guides posted before noon go out, and
       Monday at 8am with no cutoff, which takes whatever is still waiting.
       The guide row carries push_announced_at, so a guide posted at 12:30 on
       Sunday is skipped at 1pm and still found on Monday.

       Bounded to the last week, so a guide from March that somehow never got
       stamped is not announced as this week's. */
    const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
    const cutoff = ref && !Number.isNaN(Date.parse(ref)) ? new Date(ref).toISOString() : null;

    let pending = admin
      .from('guides')
      .select('id, series_id, preached_on, preacher_short, created_at')
      .eq('published', true)
      .is('push_announced_at', null)
      .gt('created_at', since);
    if (cutoff) pending = pending.lt('created_at', cutoff);

    const { data: guides } = await pending
      .order('created_at', { ascending: false })
      .limit(20);

    const guide = guides?.[0];
    if (!guide) return null;

    const now = new Date();
    return {
      title: guideGreeting(now),
      body: guideBody(guide.preacher_short ?? null, guide.preached_on ?? null, now),
      guideIds: guides!.map((g) => g.id as string),
      // The guide the words are about, the newest of the ones going out.
      open: { v: 'guide', id: String(guide.id) },
    };
  }

  if (topic === 'group_day') {
    return { title: 'Your group meets today', body: 'The guide is ready when you are.' };
  }

  /* An announcement is the one topic that is about a specific row rather than
     about whatever is newest, which is why hc_admin_send_announcement passes
     an id through as `ref`. "The newest published announcement" would be the
     wrong row every time somebody writes next month's announcement today,
     which is the whole reason announcements carry a date window.

     Composed from the row rather than from a fixed string, because unlike the
     Sunday reminder there is no sentence that covers every announcement. The
     title is the announcement's own title, so what lights up the lock screen
     is what is printed on the card they are being sent to.

     Returning null here is not a failure, it is the caller having named a row
     that has since been deleted or unpublished between the tap and the send.
     Nothing goes out and push_log records that nothing did. */
  if (topic === 'announcement') {
    if (!ref) return null;

    const { data: row } = await admin
      .from('announcements')
      .select('title, body, published')
      .eq('id', ref)
      .maybeSingle();

    if (!row || !row.published) return null;

    const title = String(row.title ?? '').trim();
    if (!title) return null;

    // APNs will happily deliver a paragraph and iOS will happily truncate it
    // mid-word on the lock screen. One sentence, or the eyebrow, is a better
    // thing to arrive than half of two sentences.
    const body = String(row.body ?? '').trim();
    return {
      title,
      body: body ? firstSentence(body) : 'Open the app to read it.',
      open: { v: 'announcement', id: ref },
    };
  }

  /* The pinned banner, read at send time rather than carried in, so the lock
     screen can never say something Home does not. Off or empty is the null
     case: an admin who took it down in the second between Save and here. */
  if (topic === 'banner') {
    const { data: rows } = await admin
      .from('app_settings')
      .select('key, value_bool, value_text')
      .in('key', ['home_banner_on', 'home_banner_message']);

    const on = (rows ?? []).find((r) => r.key === 'home_banner_on')?.value_bool === true;
    const message = String(
      (rows ?? []).find((r) => r.key === 'home_banner_message')?.value_text ?? '',
    ).replace(/\s+/g, ' ').trim();

    if (!on || !message) return null;

    // Not firstSentence(): the banner is already one line, and cutting it at
    // the first full stop would drop the half that says when.
    return {
      title: 'Home Church',
      body: message.length > 178 ? message.slice(0, 177).trimEnd() + '\u2026' : message,
    };
  }

  /* The two review topics.
   *
   * COUNTED AT SEND TIME RATHER THAN CARRIED IN. The intake knows exactly how
   * many drafts it just wrote and could pass that number through as `ref`, and
   * it deliberately does not. What an admin wants to know is how much is
   * waiting for them, not how much arrived in the last twenty minutes: a run
   * that adds one draft to a queue of three is "four things are waiting", and
   * telling them "1 new announcement" while three others sit unlooked-at is
   * how a queue quietly grows. So the intake decides WHETHER to send, because
   * only it knows something changed, and this decides WHAT to say, because
   * only the table knows what is true right now.
   *
   * A queue that emptied between the two is the null case, and it is a real
   * one: an admin who was already on the screen can approve everything in the
   * seconds it takes pg_net to hand this request over. Nothing goes out and
   * push_log records that nothing did, which is the same shape as a Monday
   * with no new guide.
   */
  if (topic === 'announcement_review') {
    const { count } = await admin
      .from('announcements')
      .select('id', { count: 'exact', head: true })
      .eq('review_state', 'pending');

    const waiting = count ?? 0;
    if (!waiting) return null;

    return {
      title: waiting === 1 ? 'An announcement needs you' : `${waiting} announcements need you`,
      body: 'Parsed out of the newsletter, and on nobody’s Home until you approve it.',
    };
  }

  /* The dates queue. Its own topic rather than a line in the one above,
   * because 0041 split the queues on the argument that vouching for a date
   * that lands in somebody's calendar is not the same act as approving the
   * wording of a card. A notification that merged them back would undo that
   * on the only screen where the difference is visible.
   */
  if (topic === 'event_review') {
    const { count } = await admin
      .from('events')
      .select('id', { count: 'exact', head: true })
      .eq('review_state', 'pending');

    const waiting = count ?? 0;
    if (!waiting) return null;

    return {
      title: waiting === 1 ? 'A date needs you' : `${waiting} dates need you`,
      body: 'Nothing reaches the calendar until you say so.',
    };
  }

  /* The sermon audio. hc_announce_new_sermon (0096) decides WHETHER: once,
     at the end of a /new-podcast run that worked, for a message from the
     last two weeks that has an episode to play. This decides WHAT, from the
     row as it is now, so the lock screen says the title Listen shows. A row
     unpublished or unlinked in the moment between is the null case. */
  if (topic === 'new_sermon') {
    if (!ref) return null;

    const { data } = await admin
      .from('podcasts')
      .select('title, preacher_short, episode_url, published')
      .eq('id', ref)
      .maybeSingle();
    const row = data as {
      title?: string; preacher_short?: string | null;
      episode_url?: string | null; published?: boolean;
    } | null;

    if (!row || !row.published || !String(row.episode_url ?? '').trim()) return null;

    const title = String(row.title ?? '').trim();
    const who = String(row.preacher_short ?? '').trim();
    return {
      title: 'Sunday’s message is up',
      body: title
        ? `${title}${who ? `, with ${who}` : ''}. Listen in the app.`
        : 'Listen in the app.',
    };
  }

  /* What an admin approved in one sitting, migration 0098. The batch id is
     the ref; the tick or Send now closed the batch before asking, so this
     reads a batch nobody can add to any more.

     READ AS IT IS NOW, not as it was approved. A card discarded, deleted or
     taken down inside the five minutes is left out, and a batch that has
     emptied is the null case: nothing goes out, push_log says so. */
  if (topic === 'approved_batch') {
    const batchId = Number(ref);
    if (!ref || !Number.isFinite(batchId)) return null;

    const { data: itemRows } = await admin
      .from('notify_batch_items')
      .select('kind, row_id, added_at')
      .eq('batch_id', batchId)
      .order('added_at', { ascending: true });
    const items = (itemRows ?? []) as BatchItem[];
    if (!items.length) return null;

    const annIds = items.filter((i) => i.kind === 'announcement').map((i) => i.row_id);
    const evIds = items.filter((i) => i.kind === 'event').map((i) => i.row_id);
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());

    let announcements: BatchAnnouncement[] = [];
    if (annIds.length) {
      const { data } = await admin
        .from('announcements')
        .select('id, title, event_id, published, deleted_at, starts_on, ends_on')
        .in('id', annIds);
      announcements = ((data ?? []) as Array<BatchAnnouncement & {
        published?: boolean; deleted_at?: string | null;
        starts_on?: string | null; ends_on?: string | null;
      }>).filter((a) => a.published && !a.deleted_at &&
        (!a.starts_on || a.starts_on <= today) && (!a.ends_on || a.ends_on > today));
    }

    let events: BatchEvent[] = [];
    if (evIds.length) {
      const { data } = await admin
        .from('events')
        .select('id, title, starts_at, time_label, published')
        .in('id', evIds);
      events = ((data ?? []) as Array<BatchEvent & { published?: boolean }>)
        .filter((e) => e.published && e.starts_at);
    }

    const picked = pickBatch(items, announcements, events);
    if (!picked.length) return null;

    const turnKey = turnKeyFor(picked);
    const { data: turnRow } = await admin
      .from('push_wording_turns')
      .select('turns')
      .eq('key', turnKey)
      .maybeSingle();
    const turn = Number((turnRow as { turns?: number } | null)?.turns ?? 0) || 0;

    const note = approvalNote(picked, turn, new Date());
    if (!note) return null;

    // A single date opens its announcement when it has one that is up, so
    // the tap lands on the same page the card on Home would open.
    let dateAnnouncementId: string | null = null;
    if (picked.length === 1 && picked[0].kind === 'event') {
      const { data: owners } = await admin
        .from('announcements')
        .select('id, published, deleted_at, starts_on, ends_on')
        .eq('event_id', picked[0].row.id);
      const live = ((owners ?? []) as Array<{
        id: string; published?: boolean; deleted_at?: string | null;
        starts_on?: string | null; ends_on?: string | null;
      }>).find((a) => a.published && !a.deleted_at &&
        (!a.starts_on || a.starts_on <= today) && (!a.ends_on || a.ends_on > today));
      dateAnnouncementId = live?.id ?? null;
    }

    return { ...note, turnKey, open: approvalOpen(picked, dateAnnouncementId) };
  }

  /* The cafe. Read at send time from the order the counter just marked
   ready; an order that has gone back to making in the meantime says
   nothing. */
  if (topic === 'cafe_ready') {
    if (!ref) return null;

    const { data } = await admin
      .from('cafe_orders')
      .select('cup_name, status, ticket_no')
      .eq('id', ref)
      .maybeSingle();
    const order = data as { cup_name?: string; status?: string } | null;

    if (!order || order.status !== 'ready') return null;

    const name = String(order.cup_name ?? '').trim();
    return {
      title: 'Your coffee’s ready',
      body: name
        ? `${name}, it’s waiting at the Happy Lion counter.`
        : 'It’s waiting at the Happy Lion counter.',
    };
  }

  /* The Instagram rail, stuck or working again.
   *
   * hc_instagram_watch (0092) decides WHETHER: six hours without a good run,
   * in the daytime, once per outage, every three days while it lasts, and
   * once when it is over. It passes `stalled`, or `recovered:` and when the
   * outage began, as ref. This decides WHAT, from instagram_sync_runs as it
   * stands at send time, so a rail that came back in the minute between the
   * two says nothing at all. The reason is the first sentence of the run's
   * own error, which instagram-fetch writes to say whose fault it is.
   */
  if (topic === 'instagram_sync') {
    const { data: latestRow } = await admin
      .from('instagram_sync_runs')
      .select('ran_at, ok, error')
      .eq('trigger', 'cron')
      .order('ran_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    const latest = latestRow as { ran_at: string; ok: boolean; error: string | null } | null;
    if (!latest) return null;

    if (ref === 'stalled') {
      if (latest.ok) return null;

      const { data: goodRow } = await admin
        .from('instagram_sync_runs')
        .select('ran_at')
        .eq('trigger', 'cron')
        .eq('ok', true)
        .order('ran_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      const good = goodRow as { ran_at: string } | null;

      const since = good
        ? `Last good check ${churchClock(good.ran_at)}.`
        : 'It has not had a good run yet.';
      const why = firstSentence(String(latest.error ?? '').trim() || 'No reason was recorded.');
      return {
        title: 'The Instagram rail has stopped updating',
        body: clip(`${since} ${why.charAt(0).toUpperCase()}${why.slice(1)}`, 178),
      };
    }

    if (ref?.startsWith('recovered')) {
      if (!latest.ok) return null;

      // Every post written since the outage began is one it had missed,
      // including those written by a run that failed on another post.
      const from = ref.slice('recovered:'.length);
      let caught = 0;
      if (from && !Number.isNaN(Date.parse(from))) {
        const { data: runs } = await admin
          .from('instagram_sync_runs')
          .select('wrote')
          .eq('trigger', 'cron')
          .gte('ran_at', new Date(from).toISOString());
        caught = ((runs ?? []) as { wrote: number | null }[])
          .reduce((n, r) => n + (Number(r.wrote) || 0), 0);
      }

      return {
        title: 'The Instagram rail is updating again',
        body: caught
          ? `It caught up the ${caught === 1 ? 'post' : `${caught} posts`} that went up while it was stuck.`
          : 'Nothing was posted while it was stuck, so nothing was missed.',
      };
    }

    return null;
  }

  return null;
}

/* A moment in the church's own time, "Thu, Oct 15, 8:23 AM", for a line
   read on a phone in New Orleans rather than in UTC. */
function churchClock(iso: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }).format(new Date(iso));
}

/* What the lock screen will show whole, and a clean cut where it would not. */
function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1).trimEnd() + '\u2026' : text;
}

/* The first sentence, or the first 140 characters on a body that does not
   have one. Cheap and deliberately not clever: a church announcement is
   written in plain sentences and the failure mode of getting this slightly
   wrong is a notification that reads a few words long, not a broken send. */
function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const end = flat.search(/[.!?](\s|$)/);
  if (end !== -1 && end < 200) return flat.slice(0, end + 1);
  return flat.length > 140 ? flat.slice(0, 139).trimEnd() + '\u2026' : flat;
}

/* --------------------------------------------------------------- sending */

/* @@ gateway:start */
interface SendOutcome {
  ok: boolean; retire: boolean; reason?: string; wrongGateway?: boolean;
  // The request never got an HTTP answer: the connection dropped under it.
  network?: boolean;
}

const PRODUCTION_HOST = 'api.push.apple.com';
const SANDBOX_HOST = 'api.sandbox.push.apple.com';

/* The gateway a token that APNS_HOST refused might belong to instead, or null
   for a host that is neither of Apple's two (a proxy, a test double), where
   there is no "other one" to guess at. */
function otherGateway(host: string): string | null {
  if (host === PRODUCTION_HOST) return SANDBOX_HOST;
  if (host === SANDBOX_HOST) return PRODUCTION_HOST;
  return null;
}

/* WHEN APPLE ANSWERS WITH THE CONNECTION RATHER THAN A STATUS. A refused
 * token usually comes back as a plain 400. But APNs can also close the whole
 * HTTP/2 connection (GOAWAY) and put the reason in the goodbye, and fetch()
 * then throws instead of returning, with the reason buried in the error text:
 *
 *   http2 error: connection error received: not a result of an error
 *   (b"{\"reason\":\"BadDeviceToken\"}")
 *
 * On 27 September that was a TestFlight phone sent to the sandbox first. It
 * was read as "network trouble", so it was never tried on production, and a
 * phone that was allowed notifications and on the list heard nothing. So the
 * reason is read out of the error, and a BadDeviceToken found there means
 * exactly what the 400 means.
 */
function fromNetworkError(err: unknown): SendOutcome {
  const text = String(err);
  if (/BadDeviceToken/.test(text)) {
    return { ok: false, retire: true, reason: `GOAWAY BadDeviceToken`, wrongGateway: true };
  }
  return { ok: false, retire: false, reason: text, network: true };
}

/* ONE PHONE, TWO GATEWAYS, AND WHY THE SECRET IS NOT ENOUGH.
 *
 * APNS_HOST picks one gateway for every phone, and the phones do not agree.
 * The admin's own phone runs whatever Xcode last put on it, which is a
 * development build with a sandbox token; everybody else is on TestFlight or
 * the App Store with a production one. So whichever way the secret is set,
 * somebody gets BadDeviceToken. In September that somebody was the only admin
 * phone, which meant every review push the intake asked for, after every
 * newsletter, went to exactly one token and was refused. Then the sender
 * retired it, the app re-registered it on the next launch, and the cycle
 * repeated, with push_log saying "1 recipient, 0 delivered" each time.
 *
 * So a BadDeviceToken is taken to mean "wrong gateway" first and "dead phone"
 * second: the token is tried once on the other gateway, and only a token both
 * of them refuse is retired. The cost is one extra request per development
 * phone per send, which on this church is a handful.
 */
async function sendEitherGateway(
  host: string,
  send: (host: string) => Promise<SendOutcome>,
): Promise<SendOutcome> {
  let first = await send(host);
  // A dropped connection says nothing about the token, and every request
  // in flight on it fails together when APNs closes it for somebody else's
  // token. One more try opens a fresh one.
  if (first.network) first = await send(host);
  if (first.ok || !first.wrongGateway) return first;

  const other = otherGateway(host);
  if (!other) return first;

  let second = await send(other);
  if (second.network) second = await send(other);
  if (second.ok) return second;

  return {
    ok: false,
    // Retired only when both gateways say it is gone. A sandbox gateway that
    // was merely unreachable is not evidence of anything.
    retire: first.retire && second.retire,
    reason: `${first.reason}; ${other}: ${second.reason}`,
  };
}
/* @@ gateway:end */

async function sendOne(
  host: string,
  token: string,
  jwt: string,
  bundleId: string,
  note: Note,
  topic: Topic,
  collapseId: string,
): Promise<SendOutcome> {
  try {
    const res = await fetch(`https://${host}/3/device/${token}`, {
      method: 'POST',
      headers: {
        authorization: `bearer ${jwt}`,
        'apns-topic': bundleId,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        // A phone that was off all weekend should not get Saturday's reminder
        // on Monday. Six hours is long enough to survive a flat battery and
        // short enough that nothing arrives stale.
        'apns-expiration': String(Math.floor(Date.now() / 1000) + 6 * 3600),
        // Two sends of the same topic collapse into one on the lock screen
        // rather than stacking, which matters if a job is ever retried.
        //
        // Announcements are the exception and pass their own id, because two
        // announcements in one week are two different things to say and
        // collapsing them would silently replace the first on the lock screen
        // of anybody who had not looked yet. Same reasoning, opposite answer:
        // the rule is one notification per thing, and for the clock topics the
        // thing is the topic.
        'apns-collapse-id': collapseId,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        // Where a tap should land: { v: 'announcement', id } and the like.
        // Beside aps, where iOS passes custom keys through to the app's tap
        // listener untouched. A build from before the listener ignores it.
        ...(note.open?.v ? { hc: note.open } : {}),
        aps: {
          alert: { title: note.title, body: note.body },
          sound: 'default',
          'thread-id': topic,
        },
      }),
    });

    if (res.ok) return { ok: true, retire: false };

    const detail = await res.text().catch(() => '');
    let reason = detail;
    try { reason = JSON.parse(detail)?.reason ?? detail; } catch { /* not json */ }

    // 410 Unregistered means the app was deleted from that phone. Apple is
    // explicit that continuing to send to it is a problem, and it is also just
    // rude bookkeeping. BadDeviceToken usually means the wrong gateway, so it
    // is only retired once the other gateway has refused it too; see
    // sendEitherGateway().
    const retire = res.status === 410 ||
      reason === 'Unregistered' ||
      reason === 'BadDeviceToken';

    return {
      ok: false, retire, reason: `${res.status} ${reason}`,
      wrongGateway: reason === 'BadDeviceToken',
    };
  } catch (err) {
    return fromNetworkError(err);
  }
}

async function sendOneFcm(
  projectId: string,
  accessToken: string,
  token: string,
  note: Note,
  topic: Topic,
  collapseId: string,
): Promise<SendOutcome> {
  const attempt = async (): Promise<SendOutcome> => {
    try {
      const res = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(fcmMessage(token, note, topic, collapseId)),
      });
      return fcmOutcome(res.status, res.ok ? '' : await res.text().catch(() => ''));
    } catch (err) {
      return { ok: false, retire: false, reason: `FCM ${err}`, network: true };
    }
  };
  // A dropped connection says nothing about the token. One more try.
  const first = await attempt();
  return first.network ? attempt() : first;
}

/* ------------------------------------------------------------------ main */

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return json({ error: 'Use POST.' }, 405);

  const cronSecret = Deno.env.get('HC_PUSH_CRON_SECRET');
  if (!cronSecret) {
    console.error('send-push: HC_PUSH_CRON_SECRET is not set on this function');
    return json({ error: 'Not configured.' }, 500);
  }

  const presented = req.headers.get('x-hc-cron-secret') ?? '';
  if (!secretsMatch(presented, cronSecret)) {
    return json({ error: 'No.' }, 401);
  }

  let body: { topic?: string; dry_run?: boolean; ref?: string | null };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Body must be JSON.' }, 400);
  }

  const topic = body.topic as Topic;
  if (!topic || !(topic in TOPIC_COLUMN)) {
    return json({ error: `Unknown topic: ${String(body.topic)}` }, 400);
  }
  const dryRun = body.dry_run === true;
  // The row a send is about (announcement, cafe_ready), or for new_guide the
  // "posted before" cutoff the Sunday clock passes. See migration 0089.
  const ref = typeof body.ref === 'string' && body.ref ? body.ref : null;

  const url = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !serviceKey) return json({ error: 'Platform env missing.' }, 500);

  const admin = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Compose first. If there is nothing to say, say nothing and write down
  // that we deliberately said nothing, so a quiet Monday is distinguishable
  // from a broken one when somebody reads push_log in three weeks.
  const note = await compose(topic, admin, ref);
  if (!note) {
    await admin.from('push_log').insert({
      topic, skipped: true, note: 'Nothing new to announce.',
    });
    return json({ ok: true, skipped: true, reason: 'nothing new' });
  }
  if (!note.open) {
    const open = topicOpen(topic, ref);
    if (open) note.open = open;
  }

  let query = admin.from('device_tokens').select('token, platform').eq('active', true);
  const column = TOPIC_COLUMN[topic];
  if (column) query = query.eq(column, true);

  /* WHO IS AN ADMIN IS ASKED OF profiles, EVERY TIME.
   *
   * device_tokens.admin_user_id says whose phone this is. It does not say that
   * they are still an admin, and the gap between those two is the whole reason
   * this is a second query rather than a `not null` filter.
   *
   * A person who is demoted keeps their phone. Nothing in the app runs on that
   * phone at the moment the church takes the role away, so nothing clears the
   * row, and the only honest place to notice is here, at the moment of
   * addressing. Asking profiles on every send means the send after a demotion
   * is the last one that phone gets, with no cleanup job, no trigger, and no
   * window where a former admin is still hearing what is in the queue.
   *
   * The cost is one query over a partial index of a handful of rows, on a
   * topic that fires a few times a week.
   */
  if (ADMIN_ONLY.has(topic)) {
    const { data: admins, error: adminError } = await admin
      .from('profiles')
      .select('id')
      .eq('role', 'admin');

    if (adminError) {
      await admin.from('push_log').insert({
        topic, failed: 1, note: `Could not read profiles: ${adminError.message}`,
      });
      return json({ error: adminError.message }, 500);
    }

    const ids = (admins ?? []).map((r) => r.id as string);
    if (ids.length === 0) {
      await admin.from('push_log').insert({
        topic, skipped: true, note: 'Nobody is an admin, so there is nobody to tell.',
      });
      return json({ ok: true, skipped: true, recipients: 0 });
    }

    query = query.in('admin_user_id', ids);
  }

  if (ONE_PHONE.has(topic)) {
    const { data } = await admin
      .from('cafe_orders')
      .select('push_token')
      .eq('id', ref ?? '')
      .maybeSingle();
    const order = data as { push_token?: string | null } | null;

    if (!order?.push_token) {
      await admin.from('push_log').insert({
        topic, skipped: true, note: 'The order has no phone to tell.',
      });
      return json({ ok: true, skipped: true, recipients: 0 });
    }

    query = query.eq('token', order.push_token);
  }

  const { data: rows, error: readError } = await query;
  if (readError) {
    await admin.from('push_log').insert({
      topic, failed: 1, note: `Could not read device_tokens: ${readError.message}`,
    });
    return json({ error: readError.message }, 500);
  }

  const tokens = (rows ?? []).map((r) => r.token as string);
  // Everything that is not Android is Apple, as it was before the column was
  // read: 'ios' is the default, and a 'web' row has never been written.
  const androidTokens = new Set(
    (rows ?? []).filter((r) => r.platform === 'android').map((r) => r.token as string),
  );
  const appleTokens = tokens.filter((t) => !androidTokens.has(t));

  if (dryRun) {
    return json({ ok: true, dry_run: true, topic, recipients: tokens.length, note });
  }

  // A guide is announced once, whether or not anybody had the switch on, so
  // a phone that turns it on next week is not told about this one then.
  const markAnnounced = async () => {
    // The approval notification's wording takes its turn, so the next one
    // reads differently. A failure here only means the same wording twice.
    if (note.turnKey) {
      await admin.rpc('hc_push_wording_turn', { p_key: note.turnKey }).then(null, () => null);
    }
    if (!note.guideIds?.length) return;
    await admin.from('guides')
      .update({ push_announced_at: new Date().toISOString() })
      .in('id', note.guideIds);
  };

  if (tokens.length === 0) {
    await markAnnounced();
    await admin.from('push_log').insert({
      topic, skipped: true, note: 'No phones have asked for this one.',
    });
    return json({ ok: true, skipped: true, recipients: 0 });
  }

  const deliveredTokens: string[] = [];
  const failures: string[] = [];
  const retire: string[] = [];
  // Why a whole side could not send at all, for push_log and the response.
  const notConfigured: string[] = [];

  // See the note next to apns-collapse-id in sendOne().
  const collapseId = (topic === 'announcement' || topic === 'cafe_ready' || topic === 'new_sermon' ||
                      topic === 'approved_batch') && ref
    ? `${topic}:${ref}` : topic;

  // Batched rather than all at once. This church is small enough that it will
  // never matter, and a congregation-sized list opening 400 sockets at once
  // would matter a lot.
  const BATCH = 20;
  const sendAll = async (list: string[], send: (t: string) => Promise<SendOutcome>) => {
    for (let i = 0; i < list.length; i += BATCH) {
      const slice = list.slice(i, i + BATCH);
      const results = await Promise.all(slice.map(send));
      results.forEach((r, n) => {
        if (r.ok) deliveredTokens.push(slice[n]);
        else {
          failures.push(r.reason ?? 'unknown');
          if (r.retire) retire.push(slice[n]);
        }
      });
    }
  };

  /* ---- Apple. Only asked for its secrets when there is an iPhone to send to. */
  if (appleTokens.length) {
    const keyId = Deno.env.get('APNS_KEY_ID');
    const teamId = Deno.env.get('APNS_TEAM_ID');
    const privateKey = Deno.env.get('APNS_PRIVATE_KEY');
    const bundleId = Deno.env.get('APNS_BUNDLE_ID');
    // Trimmed for the same reason the intake trims its IMAP host: a pasted
    // trailing space would stop this matching either gateway in otherGateway().
    const host = (Deno.env.get('APNS_HOST') ?? '').trim() || PRODUCTION_HOST;

    let jwt: string | null = null;
    if (!keyId || !teamId || !privateKey || !bundleId) {
      const missing = [
        !keyId && 'APNS_KEY_ID', !teamId && 'APNS_TEAM_ID',
        !privateKey && 'APNS_PRIVATE_KEY', !bundleId && 'APNS_BUNDLE_ID',
      ].filter(Boolean).join(', ');
      console.error('send-push: missing', missing);
      notConfigured.push(`APNs is not configured: ${missing} not set.`);
    } else {
      try {
        jwt = await apnsToken(keyId, teamId, privateKey);
      } catch (err) {
        // Almost always a mangled APNS_PRIVATE_KEY: pasted without the BEGIN and
        // END lines, or with the newlines eaten by a shell.
        console.error('send-push: could not sign the APNs token', err);
        notConfigured.push(`Could not sign the APNs token. Check APNS_PRIVATE_KEY. ${err}`);
      }
    }

    if (jwt && bundleId) {
      const signed = jwt;
      await sendAll(appleTokens, (t) => sendEitherGateway(
        host, (h) => sendOne(h, t, signed, bundleId, note, topic, collapseId),
      ));
    }
  }

  /* ---- Android. Same rule: FCM_SERVICE_ACCOUNT is read only when needed. */
  const androidList = [...androidTokens];
  if (androidList.length) {
    const account = parseServiceAccount(Deno.env.get('FCM_SERVICE_ACCOUNT'));
    let accessToken: string | null = null;
    if (typeof account === 'string') {
      console.error('send-push:', account);
      notConfigured.push(account);
    } else {
      try {
        accessToken = await fcmAccessToken(account);
      } catch (err) {
        console.error('send-push: could not get a Firebase access token', err);
        notConfigured.push(`Could not get a Firebase access token. Check FCM_SERVICE_ACCOUNT. ${err}`);
      }
    }

    if (accessToken && typeof account !== 'string') {
      const bearer = accessToken;
      await sendAll(androidList, (t) => sendOneFcm(account.project_id, bearer, t, note, topic, collapseId));
    }
  }

  // Nothing could be sent at all because of configuration: say so loudly, the
  // way this function always has when APNs was not set up.
  if (notConfigured.length && deliveredTokens.length === 0 && failures.length === 0) {
    await admin.from('push_log').insert({
      topic, recipients: tokens.length, failed: tokens.length,
      note: notConfigured.join(' | ').slice(0, 500),
    });
    return json({ error: notConfigured.join(' ') }, 500);
  }

  const retireApple = retire.filter((t) => !androidTokens.has(t));
  const retireAndroid = retire.filter((t) => androidTokens.has(t));
  if (retireApple.length) {
    await admin.from('device_tokens')
      .update({ active: false, last_error: 'Retired: APNs says this phone is gone.' })
      .in('token', retireApple);
  }
  if (retireAndroid.length) {
    await admin.from('device_tokens')
      .update({ active: false, last_error: 'Retired: Firebase says this phone is gone.' })
      .in('token', retireAndroid);
  }

  if (deliveredTokens.length) {
    await admin.from('device_tokens')
      .update({ last_push_at: new Date().toISOString(), failure_count: 0, last_error: null })
      .in('token', deliveredTokens);
  }

  await markAnnounced();

  const delivered = deliveredTokens.length;
  const failed = tokens.length - delivered;
  await admin.from('push_log').insert({
    topic,
    recipients: tokens.length,
    delivered,
    failed,
    retired: retire.length,
    note: failed ? [...notConfigured, ...failures].slice(0, 5).join(' | ').slice(0, 500) : null,
  });

  console.log(`send-push: ${topic} delivered ${delivered}/${tokens.length}, retired ${retire.length}`);
  return json({ ok: true, topic, recipients: tokens.length, delivered, failed, retired: retire.length });
});
