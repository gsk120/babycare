import { createECDH, ECDH } from "node:crypto";
import { sendNotification } from "web-push";
import { RequestError } from "./http.js";

export const pushDeviceCookie = "babycare-push-device";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const pushHost = /^(?:fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9-]+\.push\.apple\.com)$/i;

function decodeKey(value, length) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]+$/.test(value)) return null;
  const key = Buffer.from(value, "base64url");
  return key.length === length && key.toString("base64url") === value ? key : null;
}

export function pushConfig() {
  const subject = process.env.BABYCARE_VAPID_SUBJECT?.trim();
  const publicKey = process.env.BABYCARE_VAPID_PUBLIC_KEY?.trim();
  const privateKey = process.env.BABYCARE_VAPID_PRIVATE_KEY?.trim();
  const privateBytes = decodeKey(privateKey, 32);
  if (!privateBytes || !decodeKey(publicKey, 65) || !subject) return null;
  try {
    const url = new URL(subject);
    if (!(url.protocol === "mailto:" && url.pathname.includes("@")) &&
        !(url.protocol === "https:" && url.hostname)) return null;
    const pair = createECDH("prime256v1");
    pair.setPrivateKey(privateBytes);
    if (pair.getPublicKey().toString("base64url") === publicKey) return { subject, publicKey, privateKey };
  } catch {}
  return null;
}

export function pushDeviceId(request) {
  const value = request.cookies.get(pushDeviceCookie)?.value;
  return uuid.test(value ?? "") ? value : null;
}

export async function pushSchemaAvailable(db) {
  const { rows: [result] } = await db.query(
    `select to_regclass('babycare.push_subscriptions') is not null
         and to_regclass('babycare.push_deliveries') is not null as available`,
  );
  return result.available;
}

function parseSubscription({ endpoint, keys }) {
  try {
    if (typeof endpoint !== "string" || endpoint.length > 2048) throw new Error();
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || !pushHost.test(url.hostname) || url.port ||
        url.username || url.password || url.hash || url.pathname === "/") throw new Error();
    const publicKey = decodeKey(keys?.p256dh, 65);
    if (publicKey?.[0] !== 4 || !decodeKey(keys?.auth, 16)) throw new Error();
    ECDH.convertKey(publicKey, "prime256v1");
    return { endpoint: url.href, p256dh: keys.p256dh, auth: keys.auth };
  } catch {
    throw new RequestError(400, "알림 구독 정보를 확인할 수 없어요.");
  }
}

export async function isPushRegistered(db, deviceId, familyId, userId) {
  if (!deviceId) return false;
  const { rowCount } = await db.query(
    "select 1 from babycare.push_subscriptions where device_id = $1 and family_id = $2 and user_id = $3",
    [deviceId, familyId, userId],
  );
  return rowCount > 0;
}

export async function registerPush(db, deviceId, familyId, userId, payload) {
  const { endpoint, p256dh, auth } = parseSubscription(payload);
  // Subscriptions are unique both by installation and by browser endpoint.
  await db.query("select pg_advisory_xact_lock(hashtext('babycare:push-subscriptions'))");
  await db.query(
    `delete from babycare.push_subscriptions
      where (device_id = $1 or endpoint = $4)
        and (device_id, family_id, user_id, endpoint, p256dh, auth) is distinct from ($1, $2, $3, $4, $5, $6)`,
    [deviceId, familyId, userId, endpoint, p256dh, auth],
  );
  await db.query(
    `insert into babycare.push_subscriptions (device_id, family_id, user_id, endpoint, p256dh, auth)
     values ($1, $2, $3, $4, $5, $6) on conflict (device_id) do nothing`,
    [deviceId, familyId, userId, endpoint, p256dh, auth],
  );
}

export async function unregisterPush(db, deviceId) {
  if (!deviceId || !(await pushSchemaAvailable(db))) return;
  await db.query("delete from babycare.push_subscriptions where device_id = $1", [deviceId]);
}

export async function enqueueRecommendationPush(db, familyId, batchId) {
  if (!(await pushSchemaAvailable(db))) return;
  await db.query(
    `insert into babycare.push_deliveries (batch_id, subscription_id)
     select $2, s.id from babycare.push_subscriptions s
     join babycare.families f on f.id = s.family_id and f.owner_user_id = s.user_id
     where s.family_id = $1
     on conflict (batch_id, subscription_id) do nothing`,
    [familyId, batchId],
  );
}

async function claimDeliveries(db) {
  await db.query(
    "update babycare.push_deliveries set status = 'expired' where status = 'pending' and expires_at <= now()",
  );
  const { rows } = await db.query(
    `with due as (
       select d.batch_id, d.subscription_id, s.endpoint, s.p256dh, s.auth
       from babycare.push_deliveries d
       join babycare.push_subscriptions s on s.id = d.subscription_id
       join babycare.families f on f.id = s.family_id and f.owner_user_id = s.user_id
       where d.status = 'pending' and d.next_attempt_at <= now() and d.expires_at > now()
       order by d.next_attempt_at, d.batch_id, d.subscription_id
       limit 10
       for update of d skip locked
     )
     update babycare.push_deliveries d
        set attempts = d.attempts + 1, next_attempt_at = now() + interval '90 seconds'
       from due
      where (d.batch_id, d.subscription_id) = (due.batch_id, due.subscription_id)
     returning d.batch_id as "batchId", d.subscription_id as "subscriptionId", d.attempts,
               d.expires_at as "expiresAt", due.endpoint, due.p256dh, due.auth`,
  );
  return rows;
}

async function deliver(db, job, config) {
  const { batchId, subscriptionId, attempts, expiresAt } = job;
  const { rowCount } = await db.query(
    `select 1 from babycare.push_subscriptions s
     join babycare.families f on f.id = s.family_id and f.owner_user_id = s.user_id
     where s.id = $1`,
    [subscriptionId],
  );
  if (!rowCount) return "skipped";
  const ttl = Math.floor((expiresAt.getTime() - Date.now()) / 1000);
  let status = ttl > 0 ? "sent" : "expired";
  let delay = 0;
  if (ttl > 0) {
    try {
      const { endpoint, p256dh, auth } = parseSubscription({ endpoint: job.endpoint, keys: job });
      await sendNotification({ endpoint, keys: { p256dh, auth } }, JSON.stringify({ batchId }), {
        vapidDetails: config, TTL: ttl, topic: batchId.replace(/-/g, ""), timeout: 8000,
      });
    } catch (error) {
      const code = error.statusCode;
      if (code === 404 || code === 410) {
        await db.query("delete from babycare.push_subscriptions where id = $1", [subscriptionId]);
        return "invalid";
      }
      if (!(error instanceof RequestError) && (!code || code === 408 || code === 429 || code >= 500)) {
        status = "pending";
        delay = Math.min(60 * (2 ** (attempts - 1)), 1800);
      } else {
        status = "failed";
      }
    }
  }
  await db.query(
    `update babycare.push_deliveries set status = $4, next_attempt_at = now() + make_interval(secs => $5)
      where batch_id = $1 and subscription_id = $2 and attempts = $3 and status = 'pending'`,
    [batchId, subscriptionId, attempts, status, delay],
  );
  return status;
}

export async function dispatchRecommendationPush(db, config) {
  if (!(await pushSchemaAvailable(db))) return { enabled: false, processed: 0 };
  const jobs = await claimDeliveries(db);
  const results = await Promise.all(jobs.map((job) => deliver(db, job, config)));
  return { enabled: true, processed: jobs.length, sent: results.filter((status) => status === "sent").length };
}
