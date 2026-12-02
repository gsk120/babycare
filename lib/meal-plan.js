import { mealPlanBook, mealPlanRecipes, mealPlans } from "./meal-plan-data.js";

export function menuKey(name) {
  return name.normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
}

const recipeByName = Map.groupBy(Object.entries(mealPlanRecipes), ([, [name]]) => menuKey(name));
const equivalentIngredients = {
  쌀: ["쌀", "쌀가루", "초기쌀가루", "중기쌀가루", "불린쌀", "생쌀"],
  찹쌀: ["찹쌀", "찹쌀가루", "불린찹쌀"],
  소고기: ["소고기", "쇠고기", "소고기안심", "소고기우둔살", "한우안심"],
  닭고기: ["닭고기", "닭안심", "닭가슴살", "닭고기안심", "닭고기큐브"],
  애호박: ["애호박", "껍질을뺀애호박"],
  청경채: ["청경채", "청경채잎"],
  양배추: ["양배추", "양배추잎"],
  구기자: ["구기자", "구기자물"],
  새송이버섯: ["새송이버섯", "새송이"],
  양송이버섯: ["양송이버섯", "양송이"],
  새우: ["새우", "밥새우", "밥새우가루", "새우살", "생새우", "건새우"],
  김: ["김", "조미되지않은김"],
  퀴노아: ["퀴노아", "퀴노아가루"],
  달걀노른자: ["달걀노른자", "계란노른자", "노른자"],
  대구살: ["대구살", "대구"],
  어린잎채소: ["어린잎채소", "어린잎"],
  들깨: ["들깨", "들깻가루", "들깨가루"],
  비타민: ["비타민", "비타민채", "비타민잎"],
};

function ingredientKeys(ingredients = []) {
  return ingredients.flatMap((ingredient) => (typeof ingredient === "string" ? ingredient : ingredient.name)
    .split(/\s+또는\s+/u).map(menuKey));
}

function hasIngredient(keys, label) {
  return (equivalentIngredients[label] ?? [menuKey(label)]).some((name) => keys.has(name));
}

function tableRecipeId(recipe) {
  const matches = recipeByName.get(menuKey(recipe.name)) ?? [];
  return matches.find(([, [, pages]]) => recipe.sources?.some(({ sourceKey, book, page }) =>
    (sourceKey === "teuni-iyusik" || book === mealPlanBook) && pages.includes(page)))?.[0];
}

function initialPosition(plans, history) {
  for (const batch of history) {
    // Older batches carry recipe sources but do not have a stored position.
    if (batch.mealPlan) continue;
    const ids = new Set(batch.recipes.map(tableRecipeId));
    for (const plan of plans) {
      const index = plan.groups.findLastIndex(({ recipes }) => recipes.some((id) => ids.has(id)));
      if (index !== -1) return { plan, nextGroup: index + 1 };
    }
  }
  return { plan: plans[0], nextGroup: 0 };
}

export function mealPlanContext({ stage, ageMonths, menuCount = 1, history = [] }) {
  const plans = mealPlans.filter((plan) => plan.stage === stage && ageMonths >= plan.ageMonths[0] && ageMonths <= plan.ageMonths[1]);
  const latestMenus = new Set(history[0]?.recipes.map(({ name }) => menuKey(name)));
  const datesByMenu = new Map();
  const seen = new Set();
  for (const { date, recipes, sharedIngredients } of history) {
    for (const key of ingredientKeys(sharedIngredients)) seen.add(key);
    for (const recipe of recipes) {
      const menu = menuKey(recipe.name);
      if (!datesByMenu.has(menu)) datesByMenu.set(menu, date);
      for (const key of ingredientKeys(recipe.ingredients)) seen.add(key);
    }
  }
  const historyContext = { latestMenus, datesByMenu, seen };
  if (!plans.length) return { ...historyContext, positions: new Map() };

  const previous = history.find(({ mealPlan }) => plans.some(({ page }) => page === mealPlan?.page))?.mealPlan;
  let { plan, nextGroup } = previous
    ? { plan: plans.find(({ page }) => page === previous.page), nextGroup: previous.nextGroup }
    : initialPosition(plans, history);
  if (nextGroup >= plan.groups.length) {
    plan = plans.find(({ phase }) => phase === plan.phase + 1) ?? plan;
    nextGroup = 0;
  }
  const untried = (group) => group.newIngredients.filter((ingredient) => !hasIngredient(seen, ingredient));
  const maxMenusPerGroup = Math.max(...plan.groups.map(({ recipes }) => recipes.length));
  const groupCount = Math.ceil(menuCount / maxMenusPerGroup);
  const positions = new Map();
  for (const [offset, group] of plan.groups.slice(nextGroup, nextGroup + groupCount).entries()) {
    const newIngredients = untried(group);
    for (const id of group.recipes) {
      if (!positions.has(id)) positions.set(id, { index: nextGroup + offset, newIngredients });
    }
  }
  return { ...historyContext, plan, nextGroup, positions, nextIntroduction: { newIngredients: untried(plan.groups[nextGroup]) } };
}

export function plannedNewIngredients(position, ingredients) {
  const keys = new Set(ingredientKeys(ingredients));
  return position?.newIngredients.filter((ingredient) => hasIngredient(keys, ingredient)) ?? [];
}

export function mealPlanPosition(positions, recipe) {
  return positions.get(tableRecipeId(recipe));
}

export function mealPlanResult(input, recipes, sharedIngredients = []) {
  const { plan, positions, nextGroup, nextIntroduction } = mealPlanContext(input);
  if (!plan) return null;
  let lastGroup = nextGroup;
  const newIngredients = new Set();
  for (const recipe of recipes) {
    const position = mealPlanPosition(positions, recipe);
    if (position) lastGroup = Math.max(lastGroup, position.index);
    for (const ingredient of plannedNewIngredients(position ?? nextIntroduction, [...recipe.ingredients, ...sharedIngredients])) {
      newIngredients.add(ingredient);
    }
  }
  return { page: plan.page, nextGroup: lastGroup + 1, newIngredients: [...newIngredients] };
}
