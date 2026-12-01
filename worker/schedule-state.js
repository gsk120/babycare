import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { todayInKorea } from "../app/model.js";

export const appRoot = fileURLToPath(new URL("../", import.meta.url));
export const stateDir = join(appRoot, ".babycare");
export const scheduleLog = join(stateDir, "schedule.log");
export const scheduleTimePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
// All CLI and worker entry points use appRoot as cwd. A relative name also fits macOS socket limits.
export const scheduleSocket = ".babycare/schedule.sock";
export const workerLockName = "schedule-worker.lock";
const recommendationLockName = "recommendation.lock";
const settingsFile = join(stateDir, "schedule.json");
const attemptFile = join(stateDir, "schedule-attempt");
const dayMs = 24 * 60 * 60 * 1000;

function readOptional(file) {
  try { return readFileSync(file, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function writeAtomic(file, contents) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, contents, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function readSchedule() {
  const data = readOptional(settingsFile);
  if (data === null) return { time: "00:00", enabled: false };
  const settings = JSON.parse(data);
  if (typeof settings?.time !== "string" || !scheduleTimePattern.test(settings.time) ||
      typeof settings.enabled !== "boolean") throw new Error("예약 설정 파일을 읽을 수 없어요.");
  return settings;
}

export function writeSchedule(settings) {
  writeAtomic(settingsFile, JSON.stringify(settings) + "\n");
}

export function schedulePlan(now) {
  const { enabled, time } = readSchedule();
  if (!enabled) return null;
  const date = todayInKorea(now);
  const scheduledAt = Date.parse(`${date}T${time}:00+09:00`);
  const attempted = readOptional(attemptFile)?.trim() === date;
  return { date, nextAt: attempted ? scheduledAt + dayMs : scheduledAt };
}

export function claimDueSchedule() {
  return withScheduleSettingsLock(() => {
    const now = new Date();
    const plan = schedulePlan(now);
    if (!plan || plan.nextAt > now.getTime()) return null;
    writeAtomic(attemptFile, plan.date + "\n");
    return plan.date;
  });
}

export function tryAcquireLocalLock(name, { wait = false } = {}) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const fd = openSync(join(stateDir, name), "a", 0o600);
  const release = () => closeSync(fd);
  let acquired = false;
  try {
    // lockf locks the inherited open file description, which this process keeps until close.
    const result = spawnSync("/usr/bin/lockf", [...(wait ? [] : ["-t", "0"]), "-s", "3"], {
      stdio: ["ignore", "ignore", "inherit", fd],
    });
    if (result.error) throw result.error;
    if (result.status === 75) return null;
    if (result.status !== 0) throw new Error("워커 잠금을 얻지 못했어요.");
    acquired = true;
    return release;
  } finally {
    if (!acquired) release();
  }
}

export function withScheduleSettingsLock(run) {
  const release = tryAcquireLocalLock("schedule-settings.lock", { wait: true });
  if (!release) throw new Error("예약 설정 잠금을 얻지 못했어요.");
  try { return run(); }
  finally { release(); }
}

export function tryAcquireRecommendationLock() {
  return tryAcquireLocalLock(recommendationLockName);
}

export async function withRecommendationLock(run) {
  if (process.platform !== "darwin") return run();
  const release = tryAcquireRecommendationLock();
  if (!release) throw new Error("다른 추천 작업이 진행 중이에요. 완료 후 다시 실행해 주세요.");
  try { return await run(); }
  finally { release(); }
}
