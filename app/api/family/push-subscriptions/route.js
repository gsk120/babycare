import { randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import { getAuth, verifiedUser } from "../../../../lib/server/auth.js";
import { getPool, transaction } from "../../../../lib/server/database.js";
import { familyForUser } from "../../../../lib/server/family.js";
import { errorResponse, json, readJson, requireSameOrigin, RequestError, usesHttps } from "../../../../lib/server/http.js";
import { isPushRegistered, pushConfig, pushDeviceCookie, pushDeviceId, pushSchemaAvailable, registerPush, unregisterPush } from "../../../../lib/server/push.js";

export const runtime = "nodejs";

async function rememberDevice(request, deviceId) {
  const jar = await cookies();
  jar.set(pushDeviceCookie, deviceId, {
    httpOnly: true, sameSite: "lax", secure: usesHttps(request), path: "/", maxAge: 365 * 24 * 60 * 60,
  });
}

export async function GET(request) {
  try {
    const user = await verifiedUser(await getAuth(request));
    const db = await getPool();
    const family = await familyForUser(db, user.id);
    if (!(await pushSchemaAvailable(db))) return json({ publicKey: null, registered: false });
    const deviceId = pushDeviceId(request);
    const registered = await isPushRegistered(db, deviceId, family.id, user.id);
    if (registered) await rememberDevice(request, deviceId);
    return json({ publicKey: pushConfig()?.publicKey ?? null, registered });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request) {
  try {
    requireSameOrigin(request);
    const user = await verifiedUser(await getAuth(request));
    const config = pushConfig();
    const db = await getPool();
    if (!config || !(await pushSchemaAvailable(db))) throw new RequestError(503, "지금은 알림을 연결할 수 없어요.");
    const payload = await readJson(request);
    const deviceId = pushDeviceId(request) ?? randomUUID();
    await transaction(db, async (client) => {
      const family = await familyForUser(client, user.id);
      await registerPush(client, deviceId, family.id, user.id, payload);
    });
    await rememberDevice(request, deviceId);
    return json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request) {
  try {
    requireSameOrigin(request);
    await verifiedUser(await getAuth(request));
    const deviceId = pushDeviceId(request);
    if (deviceId) await unregisterPush(await getPool(), deviceId);
    return json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}
