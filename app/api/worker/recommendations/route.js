import { todayInKorea } from "../../../model.js";
import { getPool, transaction } from "../../../../lib/server/database.js";
import { errorResponse, json, readJson, RequestError } from "../../../../lib/server/http.js";
import { authorizeWorker, readScheduledFamilies, readWorkerJob, saveWorkerRecommendation } from "../../../../lib/server/worker.js";

export const runtime = "nodejs";

export async function GET(request) {
  try {
    authorizeWorker(request);
    const params = new URL(request.url).searchParams;
    const familyId = params.get("familyId");
    const mode = params.get("mode");
    const scheduled = mode === "scheduled";
    const today = todayInKorea();
    if (scheduled && familyId === null) return json(await readScheduledFamilies(await getPool(), today));
    if (scheduled && params.get("date") !== today) {
      throw new RequestError(409, "한국 시간 기준 날짜가 바뀌었어요. 추천을 다시 실행해 주세요.");
    }
    return json(await readWorkerJob(await getPool(), familyId, today, mode));
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request) {
  try {
    authorizeWorker(request);
    const payload = await readJson(request);
    const result = await transaction(await getPool(), (client) => saveWorkerRecommendation(client, payload, todayInKorea()));
    return json(result, result.status === "saved" ? 201 : 200);
  } catch (error) {
    return errorResponse(error);
  }
}
