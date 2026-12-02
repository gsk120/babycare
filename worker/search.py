import json
import os
from pathlib import Path
import re
import sys
import unicodedata

os.environ.setdefault("ANONYMIZED_TELEMETRY", "False")

import chromadb
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer


BOOK_TITLES = {
    "bbobbo-119-iyusik": "삐뽀삐뽀 119 이유식",
    "teuni-iyusik": "튼이 이유식",
}


def embed_query(model_dir, text):
    tokenizer = Tokenizer.from_file(str(model_dir / "tokenizer.json"))
    tokenizer.enable_truncation(max_length=512)
    tokens = tokenizer.encode("query: " + text)
    ids = np.asarray([tokens.ids], dtype=np.int64)
    mask = np.asarray([tokens.attention_mask], dtype=np.int64)
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    options.inter_op_num_threads = 1
    model = ort.InferenceSession(str(model_dir / "model_quantized.onnx"), sess_options=options,
                                 providers=["CPUExecutionProvider"])
    hidden = model.run(None, {"input_ids": ids, "attention_mask": mask, "token_type_ids": np.zeros_like(ids)})[0]
    pooled = (hidden * mask[:, :, None]).sum(axis=1) / mask.sum(axis=1, keepdims=True)
    return (pooled / np.linalg.norm(pooled, axis=1, keepdims=True)).tolist()


def name_key(value):
    return "".join(unicodedata.normalize("NFKC", value).casefold().split())


SECTION = r"\n(?:### )?재료와 분량\s*\n|\n### 조리\s*\n"
SHARED = r"공통량|공동 조리|여러 메뉴|메뉴별|한 칸의|함께 조리"
NUMBER = r"\d+(?:\.\d+)?(?:/[1-9]\d*)?"
UNIT = r"g|ml|cc|L|개|팩|장|큰술|작은술|티스푼|스푼|컵|방울|모|마리|대|쪽|줄기|톨"


def amount_number(value):
    number, _, divisor = value.partition("/")
    return float(number) / int(divisor or "1")


def read_ingredients(line):
    # The verified weight of the soaked rice makes this water ratio calculable.
    line = re.sub(r"(생쌀 \d+g)\(불린 뒤 (\d+)g\), 물은 불린 쌀의 (\d+)배(?=,|$)",
                  lambda match: f"{match[1]}, 물 {int(match[2]) * int(match[3])}ml", line)
    ingredients = []
    for item in re.split(r",\s*", line):
        # Preserve explicitly stated weights for a countable ingredient.
        item = re.sub(r"\s*\(불린 쌀 (?:약 )?\d+(?:\.\d+)?g\)$", "", item.strip())
        # Some entries give a worked example followed by the verified range.
        example_range = re.fullmatch(r"(.+?)\s+(\d+(?:\.\d+)?)g\s*\((?:원문 범위\s*)?(\d+(?:\.\d+)?)\s*[~–-]\s*(\d+(?:\.\d+)?)g\)", item)
        if example_range:
            name, example, lower, upper = example_range.groups()
            if not float(lower) <= float(example) <= float(upper):
                return None
            item = f"{name} {lower}~{upper}g"
        amount = re.fullmatch(
            rf"(.+?)\s+(?:(각)\s+)?({NUMBER})(?:\s*[~–-]\s*({NUMBER}))?\s*"
            rf"({UNIT})(?:\s*\((\d+(?:\.\d+)?)g\))?", item, re.I,
        )
        if amount:
            name, each, first, last, unit, weight = amount.groups()
            names = name.split("·") if each else [name]
            if weight and last or "·" in name and not each:
                return None
            lower = float(weight) if weight else amount_number(first)
            upper = amount_number(last) if last else None
            original_unit = "g" if weight else unit.lower()
            normalized = {"cc": "ml", "티스푼": "작은술", "l": "ml"}.get(original_unit, original_unit)
            factor = 1000 if original_unit == "l" else 1
            if lower <= 0 or upper is not None and upper < lower:
                return None
            ingredients.extend(
                {"name": part.strip(), "quantity": lower * factor, "unit": normalized,
                 **({"maximum": upper * factor} if upper is not None else {})}
                for part in names
            )
            continue
        qualitative = re.fullmatch(r"(.+?)\s+(약간씩?|적당량|소량|조금)(?:\s*(\(선택\)))?", item)
        if not qualitative:
            return None
        name, measure, optional = qualitative.groups()
        ingredients.append({"name": name, "amountText": measure + (" (선택)" if optional else "")})
    return ingredients


def recipe_candidate(document, metadata):
    parts = re.split(SECTION, document, maxsplit=2)
    if len(parts) != 3:
        return {"shared": metadata.get("serving_scope") == "shared_batch", "basis": None}
    section = parts[1]
    shared = metadata.get("serving_scope") == "shared_batch" or bool(re.search(SHARED, section))
    lines = [line.strip()[2:] for line in section.splitlines() if line.strip().startswith("- ")]
    steps = re.findall(r"^\s*\d+\.\s+(.+\S)\s*$", parts[2].split("\n### ", 1)[0], re.M)
    if not lines or not steps:
        return {"shared": shared, "basis": None}
    if shared:
        return {"shared": True, "basis": shared_basis(lines[0], steps, document)}

    # Read a batch's yield, excluding examples that only explain a single portion.
    yield_section = re.sub(r"(완성량[^.\n]*회분)\.\s+[^.\n]*예시는\s+[^.\n]*회분\.", r"\1.", section)
    servings = {int(a or b) for a, b in re.findall(
        r"(?<![\d~–-])([1-9]\d*)\s*회분(?!\s*(?:예시|씩))|(?:ml|g)씩\s*([1-9]\d*)\s*(?:일분|개)",
        yield_section, re.I,
    )}
    if (len(servings) != 1 or re.search(r"\d\s*[~–-]\s*\d+\s*(?:회분|일분)|성인", section)
            or any(not re.match(r"(?:원문 )?완성량", line) for line in lines[1:])):
        return {"shared": False, "basis": None}

    first = re.sub(r"^\d+\s*회분\.\s*", "", lines[0])
    # Strip source notes and yields after the primary ingredient list.
    ingredients = read_ingredients(re.split(r"\.(?!\d)", first, maxsplit=1)[0])
    basis = {"servings": servings.pop(), "ingredients": ingredients, "steps": steps} if ingredients else None
    return {"shared": False, "basis": basis}


def shared_basis(line, steps, document):
    individual = re.match(r"이 메뉴 한 칸의 (?:고유 )?재료는 ([^.]+?)(?:이다)?\.", line)
    rice = re.search(r"공통량은 생쌀 ([\d,]+)g", line)
    liquid = re.search(r"(?:육수와 물|육수와 물의)\s*(?:합계|총)\s*([\d,]+)ml", line)
    portions = re.search(r"ml씩\s*(?:각각\s*)?(\d+)개", line)
    if (not all((individual, rice, liquid, portions))
            or re.search(r"\d+ml.{0,30}\d+ml로 (?:표기|적혀)|준비물 \d+ml, 조리 본문", document)):
        return None
    ingredients = read_ingredients(individual.group(1))
    if not ingredients:
        return None
    servings = int(portions.group(1))
    total = re.search(r"총\s*(\d+)개", line)
    explicit_menus = re.search(r"(두|세) 메뉴 공통량", line)
    expected = (int(total.group(1)) / servings if total else
                {"두": 2, "세": 3}[explicit_menus.group(1)] if explicit_menus else None)
    return {
        "servings": servings, "ingredients": ingredients, "steps": steps,
        "expectedMenus": expected,
        "commonIngredients": [
            {"name": "생쌀", "quantity": int(rice.group(1).replace(",", "")), "unit": "g"},
            {"name": "육수와 물 합계", "quantity": int(liquid.group(1).replace(",", "")), "unit": "ml"},
        ],
    }

def search(root, request):
    index = root / "index"
    if not (index / "chroma.sqlite3").is_file():
        raise FileNotFoundError("검수된 Chroma 인덱스가 필요합니다.")
    client = chromadb.PersistentClient(path=str(index))
    recipes = client.get_collection("verified_recipes", embedding_function=None)
    policy = {"$and": [
        {"stage": request["stage"]},
        {"review_status": "verified"},
    ]}
    count = len(recipes.get(where=policy, include=[])["ids"])
    if not count:
        return []
    inventory = [item["name"] for item in request["inventory"] if item["available"]]
    # Put the stage and inventory first so they survive the model's token limit.
    query = (f"월령 {request['ageMonths']}개월 {request['stage']} 이유식. 보유 재료 "
             + ", ".join(inventory)
             + "\n가족 선호 " + request["familyInstructions"])
    hits = recipes.query(query_embeddings=embed_query(root / "model", query),
                         where=policy, n_results=count, include=["documents", "metadatas", "distances"])
    available_names = {name_key(name) for name in inventory}

    def rank(hit):
        metadata, _, distance, _ = hit
        ingredient_names = {name_key(name) for name in metadata.get("ingredients", "").split(",")}
        return -len(available_names & ingredient_names), distance

    candidates = zip(hits["metadatas"][0], hits["documents"][0], hits["distances"][0], hits["ids"][0])
    references = []
    for metadata, document, _, recipe_id in sorted(candidates, key=rank):
        candidate = recipe_candidate(document, metadata)
        if candidate["shared"] and not request.get("partitionCooking", False):
            continue
        source_key = metadata["source_key"]
        book = metadata.get("book_title") or BOOK_TITLES[source_key]
        references.append({
            "id": recipe_id,
            "title": metadata["title"],
            "document": document,
            "group": f"{source_key}:{metadata['pdf_pages']}" if candidate["shared"] else None,
            "sources": [{"sourceKey": source_key, "book": book, "page": int(page)}
                        for page in metadata["pdf_pages"].split(",")],
            "basis": candidate["basis"],
        })
    return references


if __name__ == "__main__":
    print(json.dumps(search(Path(sys.argv[1]), json.load(sys.stdin)), ensure_ascii=False))
