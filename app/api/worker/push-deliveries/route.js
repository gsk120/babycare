import { getPool } from "../../../../lib/server/database.js";
import { errorResponse, json } from "../../../../lib/server/http.js";
import { dispatchRecommendationPush, pushConfig } from "../../../../lib/server/push.js";
import { authorizeWorker } from "../../../../lib/server/worker.js";

export const runtime = "nodejs";
export const maxDuration = 25;

export async function POST(request) {
  try {
    authorizeWorker(request);
    const config = pushConfig();
    if (!config) return json({ enabled: false, processed: 0 });
    return json(await dispatchRecommendationPush(await getPool(), config));
  } catch (error) {
    return errorResponse(error);
  }
}
