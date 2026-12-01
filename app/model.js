export const weekdays = ["월", "화", "수", "목", "금", "토", "일"];
export const stages = ["초기", "중기", "후기", "완료기"];
export const units = ["g", "ml", "개", "팩", "장", "큰술", "작은술", "스푼", "컵", "방울", "모", "마리", "대", "쪽", "줄기", "톨"];

export function todayInKorea(now = new Date()) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export function formatDate(date) {
  return new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "long" }).format(new Date(date + "T00:00:00+09:00"));
}

export function monthsOld(birth, date) {
  const [year, month, day] = date.split("-").map(Number);
  const [birthYear, birthMonth, birthDay] = birth.split("-").map(Number);
  return Math.max(0, (year - birthYear) * 12 + month - birthMonth - Number(day < birthDay));
}

export function shoppingList(inventory, recipes) {
  const totals = new Map();
  let needsSoakedRice = false;
  for (const { ingredients } of recipes) {
    for (const item of ingredients) {
      if (item.name.split(/\s+또는\s+/).some((name) => name.trim() === "물")) continue;
      if (item.name.replace(/\s+/gu, "") === "불린쌀") {
        needsSoakedRice = true;
        continue;
      }
      const ingredient = item.name === "생쌀" ? { ...item, name: "쌀" } : item;
      if (item.amountText) {
        const key = JSON.stringify([ingredient.name, null]);
        totals.set(key, { ...ingredient, id: key });
        continue;
      }
      const key = JSON.stringify([ingredient.name, item.unit]);
      const quantity = Number(((totals.get(key)?.quantity ?? 0) + item.quantity).toFixed(3));
      totals.set(key, { ...ingredient, id: key, quantity });
    }
  }
  const needed = [...totals.values()].flatMap(({ id, name, quantity, unit, amountText }) => {
    const item = inventory.find((entry) => entry.name === name);
    if (amountText) return item?.available ? [] : [{ id, name, text: amountText, tone: "peach" }];
    if (!item?.available) return [{ id, name, text: quantity + unit + " 필요", tone: "peach" }];
    if (item.quantity == null || item.unit !== unit) return [{ id, name, text: "양 확인 필요", tone: "yellow" }];
    if (item.quantity < quantity) {
      return [{ id, name, text: Number((quantity - item.quantity).toFixed(3)) + unit + " 부족", tone: "peach" }];
    }
    return [];
  });
  if (needsSoakedRice && !inventory.some((item) => item.name === "쌀" && item.available) &&
      !needed.some((item) => item.name === "쌀")) {
    needed.push({ id: JSON.stringify(["쌀", null]), name: "쌀", text: "불려서 사용", tone: "peach" });
  }
  return needed;
}
