import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { mealPlanContext, mealPlanPosition, menuKey, plannedNewIngredients } from "../lib/meal-plan.js";
import { validateRecommendation, validateRecommendationIngredients, validateRecommendationNotices } from "../lib/recommendation.js";

const number = "[0-9]+(?:,[0-9]{3})*(?:\\.[0-9]+)?(?:/[1-9][0-9]*)?";
const packedVolume = new RegExp(`(${number})\\s*(ml|cc)\\s*(한|두|세|네|[1-9]\\d*)\\s*팩`, "gi");
const quantity = new RegExp(`(${number})(?:\\s*([~–-])\\s*(${number}))?\\s*(ml|cc|g|L|큰술|작은술|티스푼|스푼|컵|방울|모|마리|대|쪽|줄기|톨|팩|개|장)(?![a-z]|\\s*씩)`, "gi");
const packCounts = { 한: 1, 두: 2, 세: 3, 네: 4 };
const round = (value) => Number(value.toFixed(3));
const numeric = (value) => {
  const [amount, denominator = "1"] = value.replaceAll(",", "").split("/");
  return Number(amount) / Number(denominator);
};

function scaleStep(step, ratio, servings, meals) {
  if (ratio === 1) return step;
  return step.replace(packedVolume, (_, volume, unit, count) => `${numeric(volume) * (packCounts[count] ?? Number(count))}${unit} 분량`)
    .replace(quantity, (_, amount, separator, end, unit) =>
      `${round(numeric(amount) * ratio)}${end ? separator + round(numeric(end) * ratio) : ""}${unit}`)
    .replace(/(\d+)\s*(회분|일분|끼)/g, (match, count, unit) => Number(count) === servings ? `${meals}${unit === "일분" ? "회분" : unit}` : match);
}

function prepareChoices(references, input, partitionCooking) {
  const { positions, nextIntroduction, latestMenus, datesByMenu } = mealPlanContext(input);
  const individual = [];
  const groups = new Map();
  for (const { basis, document, ...reference } of references) {
    const position = mealPlanPosition(positions, { name: reference.title, sources: reference.sources });
    const key = menuKey(reference.title);
    const history = {
      planGroup: position?.index ?? null,
      newIngredients: plannedNewIngredients(position ?? nextIntroduction, [...(basis?.ingredients ?? []), ...(basis?.commonIngredients ?? [])]),
      lastRecommendedOn: datesByMenu.get(key) ?? null,
      fromLatestBatch: latestMenus.has(key),
    };
    if (!reference.group) {
      if (basis) individual.push({ ...reference, ...basis, ...history });
      continue;
    }
    if (partitionCooking) {
      const group = groups.get(reference.group) ?? [];
      group.push({ ...reference, ...(basis ?? {}), ...history });
      groups.set(reference.group, group);
    }
  }
  const shared = [...groups.values()].filter((group) => {
    const common = JSON.stringify(group[0].commonIngredients);
    return group.length === input.menuCount && group.length >= 2 &&
      group.some(({ expectedMenus }) => expectedMenus === group.length) &&
      group.every(({ expectedMenus, commonIngredients, ingredients }) =>
        ingredients && (expectedMenus == null || expectedMenus === group.length) && JSON.stringify(commonIngredients) === common) &&
      group.reduce((sum, recipe) => sum + recipe.servings, 0) === input.totalMeals;
  });
  const groupRank = ({ planGroup }) => planGroup ?? Infinity;
  const compare = (a, b) => (groupRank(a) - groupRank(b)) || b.newIngredients.length - a.newIngredients.length ||
    (a.lastRecommendedOn ?? "").localeCompare(b.lastRecommendedOn ?? "");
  individual.sort(compare);
  shared.sort((a, b) => compare([...a].sort(compare)[0], [...b].sort(compare)[0]));
  const all = { individual, shared };
  const fresh = {
    individual: individual.filter(({ fromLatestBatch }) => !fromLatestBatch),
    shared: shared.filter((group) => group.every(({ fromLatestBatch }) => !fromLatestBatch)),
  };
  const hasRepeats = fresh.individual.length !== individual.length || fresh.shared.length !== shared.length;
  return { all, preferred: hasRepeats && canRecommend(fresh, input) ? fresh : all };
}

function canRecommend({ individual, shared }, { menuCount }) {
  return shared.length > 0 || new Set(individual.map(({ title }) => menuKey(title))).size >= menuCount;
}

function focusedCandidates(individual, menuCount) {
  const planned = individual.filter(({ planGroup, newIngredients }) => planGroup !== null || newIngredients.length > 0);
  const rank = ({ planGroup }) => planGroup ?? Infinity;
  const seen = new Set();
  for (const recipe of planned) {
    seen.add(menuKey(recipe.title));
    if (seen.size === menuCount) {
      return planned.filter((other) => rank(other) < rank(recipe) ||
        (rank(other) === rank(recipe) && other.newIngredients.length >= recipe.newIngredients.length));
    }
  }
  return individual.slice(0, Math.max(18, menuCount * 2));
}

function scaleIngredients(ingredients, ratio) {
  return ingredients.map(({ name, quantity, unit, amountText, maximum }) => {
    if (amountText) return { name, amountText };
    const scaled = round(quantity * ratio);
    if (maximum !== undefined) return { name, amountText: `${scaled}~${round(maximum * ratio)}${unit}` };
    return { name, quantity: scaled, unit };
  });
}

function buildRecommendation(plan, references, input, partitionCooking) {
  const sources = new Map(references.map((reference) => [reference.id, reference]));
  if (!Array.isArray(plan?.menus) || !Array.isArray(plan.servingRequests) || plan.servingRequests.length > 30) {
    throw new Error("추천 메뉴와 분량 요청을 확인해 주세요.");
  }
  const recipes = new Map(plan.menus.map(({ recipeId, meals, reason, notices }) => {
    const reference = sources.get(recipeId);
    if (!reference) throw new Error("검수된 책 레시피 안에서 메뉴를 선택해 주세요.");
    const ratio = meals / reference.servings;
    return [recipeId, {
      name: reference.title, meals, reason, sources: reference.sources,
      ingredients: scaleIngredients(reference.ingredients, ratio),
      steps: reference.steps.map((step) => scaleStep(step, ratio, reference.servings, meals)),
      notices: validateRecommendationNotices(notices),
    }];
  }));
  if (recipes.size !== plan.menus.length) throw new Error("같은 책 레시피를 여러 번 선택했어요.");
  const group = plan.menus.map(({ recipeId }) => sources.get(recipeId)).find((reference) => reference.group);
  let sharedIngredients = [];
  if (group) {
    const members = references.filter((reference) => reference.group === group.group);
    if (members.length !== recipes.size || members.some(({ id, servings }) => recipes.get(id)?.meals !== servings)) {
      throw new Error("공동 조리는 원본 묶음 전체와 원래 끼 수로 선택해 주세요.");
    }
    sharedIngredients = validateRecommendationIngredients(group.commonIngredients);
  }
  for (const { recipeId, ingredient, grams } of plan.servingRequests) {
    const recipe = recipes.get(recipeId);
    const actual = recipe?.ingredients.find(({ name }) => name === ingredient);
    const reference = sources.get(recipeId);
    const original = reference?.ingredients.find(({ name }) => name === ingredient);
    if (!actual || original?.unit !== "g" || !Number.isFinite(grams) || grams <= 0 || grams >= 1e9) {
      throw new Error("분량 요청을 선택한 책 레시피의 재료와 연결해 주세요.");
    }
    if (original.maximum !== undefined) {
      recipe.notices.push({
        heading: `${recipe.meals}끼 기준 · ${actual.name} ${actual.amountText}`,
        detail: `요청하신 ${grams}g을 고정하는 대신, 책에 적힌 재료량 범위를 환산해 표시했어요.`,
      });
      continue;
    }
    if (Math.abs(actual.quantity - grams) <= 0.001) continue;
    const servingCount = round(reference.servings * grams / original.quantity);
    recipe.notices.push({
      heading: `${recipe.meals}끼 기준 · ${actual.name} ${actual.quantity}g`,
      detail: `요청하신 ${grams}g은 이 책 레시피의 배합으로 ${servingCount}끼 분량이에요.`,
    });
  }
  const notices = validateRecommendationNotices(plan.notices);
  if (partitionCooking && !group && !notices.some(({ heading, detail }) => /칸막이|공동 조리/.test(heading + detail))) {
    notices.push({
      heading: "이번에는 개별 조리 레시피로 준비했어요",
      detail: references.some((reference) => reference.group)
        ? "이번 추천에는 가족의 조건을 모두 충족하는 칸막이 조리 묶음을 적용하지 못했어요."
        : "현재 이유식 단계와 설정한 메뉴 수·총 끼 수에 맞는 칸막이 조리 묶음이 없어요.",
    });
  }
  return {
    recipes: validateRecommendation({ recipes: [...recipes.values()] }, input),
    notices: validateRecommendationNotices(notices),
    sharedIngredients,
  };
}

const State = Annotation.Root({
  references: Annotation(),
  choices: Annotation(),
  submittedChoices: Annotation(),
  attempt: Annotation(),
  previousResult: Annotation(),
  outcome: Annotation(),
  best: Annotation(),
  requests: Annotation(),
});

const noticeCount = (outcome) => outcome.notices.length + outcome.recipes.reduce((count, recipe) => count + recipe.notices.length, 0);

export async function runRecommendationWorkflow(input, { search, select, partitionCooking = false }) {
  const graph = new StateGraph(State)
    .addNode("search", async () => ({ references: await search() }))
    .addNode("prepare", ({ references }) => ({ choices: prepareChoices(references, input, partitionCooking) }))
    .addNode("select", async ({ choices, attempt, previousResult }) => {
      const { individual, shared } = attempt < 2 ? choices.preferred : choices.all;
      const submittedChoices = [
        ...shared.flat(),
        ...(attempt === 0 ? focusedCandidates(individual, input.menuCount) : individual),
      ];
      return { attempt: attempt + 1, submittedChoices, outcome: await select(submittedChoices, previousResult) };
    })
    .addNode("validate", ({ submittedChoices, outcome, best, requests }) => {
      try {
        if (outcome?.menus?.length === 0) {
          const [notice] = validateRecommendationNotices(outcome.notices);
          return { previousResult: {
            instruction: "재고나 가족 선호를 맞추기 어려우면, 지킬 수 있는 필수 조건을 모두 만족하는 대체 메뉴를 선택하고 미반영 이유를 안내해 주세요.",
            detail: notice?.detail ?? "모델이 메뉴를 선택하지 않았어요.",
          } };
        }
        const proposal = buildRecommendation(outcome, submittedChoices, input, partitionCooking);
        if (requests?.some(({ ingredient, grams }) => !outcome.servingRequests.some((item) =>
          item.grams === grams && (item.ingredient.includes(ingredient) || ingredient.includes(item.ingredient))))) {
          throw new Error("이전 분량 요청을 유지한 채 다른 조합을 찾아 주세요.");
        }
        const alternative = noticeCount(proposal) > 0 ? proposal : null;
        return {
          best: !best || noticeCount(proposal) < noticeCount(best) ? proposal : best,
          requests: requests ?? outcome.servingRequests,
          previousResult: alternative ? { ...alternative, instruction: "이전 안내에 나온 요청을 원본 비율과 필수 조건을 유지하면서 더 많이 충족하는 조합을 찾아 주세요." } : null,
        };
      } catch (error) {
        return { previousResult: { instruction: error.message } };
      }
    })
    .addEdge(START, "search")
    .addEdge("search", "prepare")
    .addConditionalEdges("prepare", ({ choices }) => canRecommend(choices.all, input) ? "select" : END, ["select", END])
    .addEdge("select", "validate")
    .addConditionalEdges("validate", ({ attempt, previousResult, best, choices }) =>
      previousResult && (attempt < 2 || (attempt === 2 && !best && choices.preferred !== choices.all)) ? "select" : END,
    ["select", END])
    .compile();
  const { best, choices, previousResult } = await graph.invoke({ attempt: 0 });
  if (best) return best;
  if (!canRecommend(choices.all, input)) {
    return { failure: "insufficient_recipes", detail: `책에 적힌 분량을 계산할 수 있는 서로 다른 메뉴가 ${input.menuCount}개보다 적어요.` };
  }
  return { failure: "no_valid_combination", detail: previousResult?.detail ?? previousResult?.instruction ?? "검증을 통과한 조합을 선택하지 못했어요." };
}
