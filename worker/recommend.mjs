import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { todayInKorea } from "../app/model.js";
import { mealPlanResult } from "../lib/meal-plan.js";
import { maxFamilyInstructions, recommendationWorkflowVersion } from "../lib/recommendation.js";
import { workerApi, workerRequest } from "./api.js";
import { familyInstructionsFor, selectRecommendation } from "./codex.js";
import { processRecipeImages } from "./recipe-images.js";
import { runRecommendationWorkflow } from "./recommendation-workflow.js";
import { appRoot, withRecommendationLock } from "./schedule-state.js";

const execute = promisify(execFile);
const familyPromptVersion = 4;

async function localFamilyInstructions(job, origin, familyId, { writeCache = true } = {}) {
  const directory = join(appRoot, ".babycare", "family-prompts");
  const key = createHash("sha256").update(JSON.stringify([origin, familyId.toLowerCase()])).digest("hex");
  const file = join(directory, key + ".json");
  try {
    const cached = JSON.parse(await readFile(file, "utf8"));
    if (cached?.version === familyPromptVersion && cached.feedbackDigest === job.feedbackDigest && typeof cached.instructions === "string" &&
        cached.instructions.trim() && cached.instructions.length <= maxFamilyInstructions &&
        typeof cached.partitionCooking === "boolean") return { instructions: cached.instructions, partitionCooking: cached.partitionCooking };
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }

  const preferences = await familyInstructionsFor(job);
  if (!writeCache) return preferences;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, randomUUID() + ".tmp");
  try {
    await writeFile(temporary, JSON.stringify({ version: familyPromptVersion, feedbackDigest: job.feedbackDigest, ...preferences }), { mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  return preferences;
}

async function search({ ageMonths, stage, menuCount, inventory }, familyInstructions, partitionCooking) {
  const root = resolve(appRoot, process.env.BABYCARE_CHROMA_DIR || ".chroma/babycare-reference");
  const localPython = join(root, "venv", "bin", "python");
  const python = process.env.BABYCARE_WORKER_PYTHON || (existsSync(localPython) ? localPython : "python3");
  try {
    const run = execute(python, [join(appRoot, "worker", "search.py"), root], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
    run.child.stdin.on("error", () => {});
    run.child.stdin.end(JSON.stringify({ ageMonths, stage, menuCount, inventory, familyInstructions, partitionCooking }));
    return JSON.parse((await run).stdout);
  } catch {
    throw new Error("로컬 Chroma 검색에 실패했어요. Python 의존성과 인덱스 경로를 확인해 주세요.");
  }
}

async function renderSavedRecipeImages(familyId, batch) {
  try {
    const { generated, recovered } = await processRecipeImages(familyId, batch.id);
    if (generated || recovered) console.error(`조리 이미지 ${generated + recovered}장을 저장했어요.`);
  } catch (error) {
    console.error(`추천은 저장됐어요. 조리 이미지는 ./babycare images 명령으로 다시 시도할 수 있어요. ${error.message}`);
  }
}

async function dispatchPush() {
  try {
    const { url, token } = workerApi("/api/worker/push-deliveries");
    const { processed, sent } = await workerRequest(url, token, {});
    if (processed) console.log(`추천 알림 처리 ${processed}건, 발송 ${sent}건`);
  } catch (error) {
    console.error(`추천 알림 발송을 요청하지 못했어요. ${error.message}`);
  }
}

async function recommendFamily({ url, token }, familyId, { date, preview } = {}) {
  const jobUrl = new URL(url);
  jobUrl.searchParams.set("familyId", familyId);
  if (date) {
    jobUrl.searchParams.set("mode", "scheduled");
    jobUrl.searchParams.set("date", date);
  }
  if (preview) jobUrl.searchParams.set("mode", "preview");
  const job = await workerRequest(jobUrl, token);
  if (preview && job.status !== "preview_ready") throw new Error("미리보기를 지원하는 최신 웹 API를 먼저 배포해 주세요.");
  if (date && ["already_saved", "not_scheduled"].includes(job.status)) return job;
  if (job.status === "already_saved") {
    console.log(JSON.stringify(job));
    await renderSavedRecipeImages(familyId, job.batch);
    return job;
  }
  if (job.status !== (preview ? "preview_ready" : "ready") || (date && job.input?.date !== date)) {
    throw new Error("워커 작업을 가져오지 못했어요.");
  }
  if (!Array.isArray(job.input?.history)) throw new Error("추천 이력을 제공하는 최신 웹 API를 먼저 배포해 주세요.");

  const { instructions, partitionCooking } = await localFamilyInstructions(job, url.origin, familyId, { writeCache: !preview });
  const { detail, ...result } = await runRecommendationWorkflow(job.input, {
    partitionCooking,
    search: () => search(job.input, instructions, partitionCooking),
    select: (references, previousResult) => selectRecommendation({ ...job.input, partitionCooking }, instructions, references, previousResult),
  });
  if (preview) {
    const mealPlan = result.failure ? null : mealPlanResult(job.input, result.recipes, result.sharedIngredients);
    console.log(JSON.stringify({ status: result.failure ? "unavailable" : "preview", date: job.input.date, ...result,
      ...(detail && { detail }), mealPlan }, null, 2));
    return;
  }
  const saved = await workerRequest(url, token, { familyId, date: job.input.date,
    snapshot: job.snapshot, workflowVersion: recommendationWorkflowVersion, ...result,
    ...(date && { scheduled: true }) });
  if (!date) console.log(JSON.stringify(saved));
  if (saved.status === "saved") await dispatchPush();
  if (saved.batch && (!date || saved.status === "saved")) await renderSavedRecipeImages(familyId, saved.batch);
  return saved;
}

async function runScheduled(expectedDate) {
  let date = expectedDate ?? todayInKorea();
  let listFailed = false;
  const counts = { saved: 0, skipped: 0, failed: 0 };
  try {
    const api = workerApi("/api/worker/recommendations");
    const listUrl = new URL(api.url);
    listUrl.searchParams.set("mode", "scheduled");
    const work = await workerRequest(listUrl, api.token);
    if (!Array.isArray(work.families) || !/^\d{4}-\d{2}-\d{2}$/.test(work.date)) {
      throw new Error("오늘의 추천 대상 목록을 가져오지 못했어요. 예약 API가 배포됐는지 확인해 주세요.");
    }
    if (expectedDate && work.date !== expectedDate) throw new Error("목록을 가져오는 중 한국 날짜가 바뀌었어요.");
    date = work.date;
    for (const { familyId, alreadySaved } of work.families) {
      try {
        if (alreadySaved) {
          counts.skipped += 1;
          continue;
        }
        const result = await recommendFamily(api, familyId, { date });
        if (result.status === "saved") counts.saved += 1;
        else if (["already_saved", "not_scheduled"].includes(result.status)) counts.skipped += 1;
        else throw new Error(result.reason || "추천을 저장하지 못했어요.");
      } catch (error) {
        counts.failed += 1;
        console.error(`[${date}] 가족 ${familyId} 추천 실패. ${error.message}`);
      }
    }
  } catch (error) {
    console.error(`[${date}] 예약 실행 실패. ${error.message}`);
    listFailed = true;
  } finally {
    console.log(`[${date}] 추천 저장 ${counts.saved}건, 건너뜀 ${counts.skipped}건, 실패 ${counts.failed}건`);
  }
  return listFailed || counts.failed > 0 ? 1 : 0;
}

async function main() {
  const { values } = parseArgs({ options: {
    family: { type: "string" }, preview: { type: "boolean" }, help: { type: "boolean" },
    scheduled: { type: "boolean" }, daemon: { type: "boolean" }, automatic: { type: "boolean" },
  } });
  if (values.help) {
    console.log("npm run worker:recommend -- --family <가족 UUID> [--preview]");
    return;
  }
  if (values.scheduled && !values.family && !values.preview) {
    if (values.automatic) return; // Old LaunchAgents are retired by schedule start.
    if (values.daemon) {
      const { startScheduleDaemon } = await import("./schedule-daemon.js");
      await startScheduleDaemon(runScheduled, dispatchPush);
    } else {
      process.exitCode = await withRecommendationLock(() => runScheduled());
    }
    return;
  }
  if (!values.family || values.scheduled || values.daemon || values.automatic) throw new Error("--family에 대상 가족 UUID를 지정해 주세요.");
  await withRecommendationLock(() => recommendFamily(workerApi("/api/worker/recommendations"), values.family, values));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
