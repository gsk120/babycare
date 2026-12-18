import { createHash, timingSafeEqual } from "node:crypto";
import { monthsOld } from "../../app/model.js";
import { mealPlanResult } from "../meal-plan.js";
import { recommendationWorkflowVersion, validateRecommendation, validateRecommendationIngredients, validateRecommendationNotices } from "../recommendation.js";
import { lockFamilyFeedback } from "./database.js";
import { RequestError } from "./http.js";
import { enqueueRecommendationPush } from "./push.js";
import { imageSchemaAvailable, registerRecipeImages } from "./recipe-images.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hash = (value) => createHash("sha256").update(value).digest();
const digest = (value) => hash(JSON.stringify(value)).toString("hex");

export function authorizeWorker(request) {
  const token = process.env.BABYCARE_WORKER_TOKEN?.trim();
  if (!token) throw new RequestError(503, "워커 인증 설정이 필요해요.");
  if (!timingSafeEqual(hash(request.headers.get("authorization") ?? ""), hash(`Bearer ${token}`))) {
    throw new RequestError(401, "워커 인증에 실패했어요.");
  }
}

function requireFamilyId(familyId) {
  if (typeof familyId !== "string" || !uuid.test(familyId)) throw new RequestError(400, "가족 ID를 확인해 주세요.");
}

function weekdayBit(date) {
  const sundayFirst = new Date(`${date}T00:00:00Z`).getUTCDay();
  return 1 << ((sundayFirst + 6) % 7);
}

export async function readScheduledFamilies(db, date) {
  const { rows: families } = await db.query(
    `select s.family_id as "familyId", (b.id is not null) as "alreadySaved"
       from babycare.recommendation_settings s
       left join babycare.recommendation_batches b
         on b.family_id = s.family_id and b.recommendation_date = $1
      where (s.weekday_mask & $2::integer) <> 0
      order by s.family_id`,
    [date, weekdayBit(date)],
  );
  return { date, families };
}

async function existingBatch(db, familyId, date) {
  const { rows: [batch] } = await db.query(
    `select id, recommendation_date::text as date, menu_count as "menuCount", total_meals as "totalMeals"
       from babycare.recommendation_batches
      where family_id = $1 and recommendation_date = $2`,
    [familyId, date],
  );
  return batch;
}

async function familyContext(db, familyId, date, scheduled = false) {
  const { rows: [row] } = await db.query(
    `select c.birth_date::text as birth, c.stage, s.weekday_mask, s.menu_count as "menuCount", s.total_meals as "totalMeals",
            (select coalesce(jsonb_agg(jsonb_build_object('name', i.name, 'available', i.available,
                        'quantity', i.quantity, 'unit', i.unit) order by i.id), '[]')
               from babycare.inventory_items i where i.family_id = f.id) as inventory,
            (select coalesce(jsonb_agg(jsonb_build_object('date', r.occurred_on, 'createdAt', r.created_at, 'kind', r.kind,
                        'dish', r.dish_name, 'notes', r.feedback) order by r.created_at, r.id), '[]')
               from babycare.care_records r where r.family_id = f.id and r.feedback is not null
                and r.occurred_on <= $2) as feedback,
            (select coalesce(jsonb_agg(jsonb_build_object(
                       'date', b.recommendation_date::text, 'mealPlan', to_jsonb(b)->'meal_plan',
                       'sharedIngredients', coalesce(to_jsonb(b)->'shared_ingredients', '[]'::jsonb),
                       'recipes', coalesce((select jsonb_agg(jsonb_build_object(
                          'name', d.name, 'sources', i.sources, 'ingredients', jsonb_path_query_array(i.ingredients, '$[*].name')
                        ) order by i.position) from babycare.recommendation_items i
                         join babycare.dish_catalog d on d.id = i.dish_id where i.batch_id = b.id), '[]'::jsonb)
                     ) order by b.recommendation_date desc), '[]'::jsonb)
               from babycare.recommendation_batches b where b.family_id = f.id and b.recommendation_date < $2) as history
       from babycare.families f
       left join babycare.child_profiles c on c.family_id = f.id
       left join babycare.recommendation_settings s on s.family_id = f.id
      where f.id = $1`,
    [familyId, date],
  );
  if (!row) throw new RequestError(404, "가족을 찾을 수 없어요.");
  if (scheduled && !(row.weekday_mask & weekdayBit(date))) return null;
  if (!row.birth || !row.stage || !Number.isInteger(row.menuCount) || row.menuCount < 1 || row.menuCount > 30 ||
      !Number.isInteger(row.totalMeals) || row.totalMeals < row.menuCount || row.totalMeals > 99) {
    throw new RequestError(409, "가족의 아이 프로필과 추천 설정을 먼저 등록해 주세요.");
  }
  const input = { date, ageMonths: monthsOld(row.birth, date), stage: row.stage,
    menuCount: row.menuCount, totalMeals: row.totalMeals, inventory: row.inventory, history: row.history };
  const feedbackDigest = digest([1, row.feedback]);
  return {
    input,
    snapshot: digest([familyId, input, feedbackDigest]),
    feedbackDigest,
    feedback: row.feedback,
  };
}

export async function readWorkerJob(db, familyId, date, mode) {
  requireFamilyId(familyId);
  if (mode !== "preview") {
    const batch = await existingBatch(db, familyId, date);
    if (batch) return { status: "already_saved", batch };
  }
  const context = await familyContext(db, familyId, date, mode === "scheduled");
  if (!context) return { status: "not_scheduled" };
  if (mode === "preview") {
    const { input, feedbackDigest, feedback } = context;
    return { status: "preview_ready", input, feedbackDigest, feedback };
  }
  return { status: "ready", ...context };
}

export async function saveWorkerRecommendation(db, payload, today) {
  const { familyId, date, snapshot } = payload;
  requireFamilyId(familyId);
  if (payload.workflowVersion !== recommendationWorkflowVersion) {
    throw new RequestError(409, "책 레시피를 검증하는 최신 추천 워커로 다시 실행해 주세요.");
  }
  if (date !== today) throw new RequestError(409, "한국 시간 기준 날짜가 바뀌었어요. 추천을 다시 실행해 주세요.");
  await lockFamilyFeedback(db, familyId);
  const existing = await existingBatch(db, familyId, date);
  if (existing) return { status: "already_saved", batch: existing };
  const context = await familyContext(db, familyId, date, payload.scheduled === true);
  if (!context) return { status: "not_scheduled" };
  if (snapshot !== context.snapshot) throw new RequestError(409, "가족 데이터가 바뀌었어요. 추천을 다시 실행해 주세요.");

  if (payload.failure !== undefined) {
    if (!["insufficient_recipes", "no_valid_combination"].includes(payload.failure) || payload.recipes !== undefined) {
      throw new RequestError(400, "추천 실패 이유를 확인해 주세요.");
    }
    await db.query(
      `insert into babycare.recommendation_failures (family_id, recommendation_date, reason)
       values ($1, $2, $3) on conflict (family_id, recommendation_date) do update set reason = excluded.reason`,
      [familyId, date, payload.failure],
    );
    return { status: "unavailable", reason: payload.failure, date };
  }

  let recipes;
  let notices;
  let sharedIngredients;
  let mealPlan;
  try {
    recipes = validateRecommendation(payload, context.input);
    notices = validateRecommendationNotices(payload.notices);
    sharedIngredients = validateRecommendationIngredients(payload.sharedIngredients ?? []);
    mealPlan = mealPlanResult(context.input, recipes, sharedIngredients);
  }
  catch (error) { throw new RequestError(400, error.message); }

  const { menuCount, totalMeals } = context.input;
  const { rows: [batch] } = await db.query(
    `insert into babycare.recommendation_batches (family_id, recommendation_date, menu_count, total_meals, notices, shared_ingredients, meal_plan)
     values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb) on conflict (family_id, recommendation_date) do nothing
     returning id, recommendation_date::text as date, menu_count as "menuCount", total_meals as "totalMeals"`,
    [familyId, date, menuCount, totalMeals, JSON.stringify(notices), JSON.stringify(sharedIngredients), mealPlan && JSON.stringify(mealPlan)],
  );
  if (!batch) return { status: "already_saved", batch: await existingBatch(db, familyId, date) };

  const names = recipes.map(({ name }) => name).sort();
  await db.query(
    `insert into babycare.dish_catalog (name) select unnest($1::text[]) on conflict (name) do nothing`,
    [names],
  );
  const entries = recipes.map((recipe, index) => ({ ...recipe, position: index + 1 }));
  const { rowCount } = await db.query(
    `with entries as (
       select * from jsonb_to_recordset($2::jsonb)
         as r(name text, position integer, meals integer, ingredients jsonb, steps text[], reason text, sources jsonb, notices jsonb)
     )
     insert into babycare.recommendation_items (batch_id, dish_id, position, meals, ingredients, instructions, reason, sources, notices)
     select $1, d.id, r.position, r.meals, r.ingredients, r.steps, r.reason, r.sources, r.notices
       from entries r join babycare.dish_catalog d on d.name = r.name`,
    [batch.id, JSON.stringify(entries)],
  );
  if (rowCount !== recipes.length) throw new RequestError(409, "메뉴가 변경됐어요. 추천을 다시 실행해 주세요.");
  await db.query("savepoint recipe_images");
  try {
    if (await imageSchemaAvailable(db)) await registerRecipeImages(db, batch.id, context.input.stage);
  } catch (error) {
    await db.query("rollback to savepoint recipe_images");
    console.error("Babycare recipe image registration failed", error?.code ?? error?.name ?? "unknown");
  }
  await db.query("release savepoint recipe_images");
  await enqueueRecommendationPush(db, familyId, batch.id);
  return { status: "saved", batch };
}
