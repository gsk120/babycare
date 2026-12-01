import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  appRoot, readSchedule, scheduleLog, scheduleSocket, scheduleTimePattern, stateDir, tryAcquireLocalLock,
  tryAcquireRecommendationLock, withScheduleSettingsLock, workerLockName, writeSchedule,
} from "./schedule-state.js";

const workerArgs = ["--env-file-if-exists=.env.worker", join(appRoot, "worker", "recommend.mjs"), "--scheduled"];

function isWorkerRunning() {
  if (process.platform !== "darwin" || !existsSync(join(stateDir, workerLockName))) return false;
  const release = tryAcquireLocalLock(workerLockName);
  if (!release) return true;
  release();
  return false;
}

function requestWorker(command = "") {
  return new Promise((resolve, reject) => {
    const socket = createConnection(scheduleSocket);
    let response = "";
    socket.setEncoding("utf8");
    socket.setTimeout(3000, () => socket.destroy(new Error("워커가 응답하지 않았어요.")));
    socket.once("connect", () => {
      if (command === "stop") socket.setTimeout(0);
      socket.end(command);
    });
    socket.on("data", (data) => { response += data; });
    socket.once("close", () => resolve(response));
    socket.once("error", (error) => {
      if (["ENOENT", "ECONNREFUSED"].includes(error.code)) resolve(null);
      else reject(error);
    });
  });
}

function retireLegacyAgent() {
  const projectId = createHash("sha256").update(appRoot).digest("hex").slice(0, 12);
  const label = `com.babycare.recommendations.${projectId}`;
  const file = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
  if (!existsSync(file)) return;

  const service = `gui/${process.getuid()}/${label}`;
  const env = { ...process.env, LC_ALL: "C" };
  const status = spawnSync("/bin/launchctl", ["print", service], { encoding: "utf8", env });
  if (status.error) throw status.error;
  if (status.status === 0) {
    const result = spawnSync("/bin/launchctl", ["bootout", service], { encoding: "utf8", env });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`기존 launchd 예약을 해제하지 못했어요. ${result.stderr.trim()}`);
  } else if (!/Could not find (?:service|domain)/i.test(status.stderr)) {
    throw new Error(`기존 launchd 예약을 확인하지 못했어요. ${status.stderr.trim()}`);
  }
  rmSync(file);
}

async function startWorker() {
  if (process.platform !== "darwin") throw new Error("추천 예약 워커는 iMac에서 기동해 주세요.");
  if (isWorkerRunning()) {
    console.log("추천 예약 워커가 이미 기동 중이에요.");
    return;
  }
  withScheduleSettingsLock(() => {
    readSchedule();
    retireLegacyAgent();
  });

  const output = openSync(scheduleLog, "a", 0o600);
  let child;
  try {
    child = spawn(process.execPath, [...workerArgs, "--daemon"], {
      cwd: appRoot, detached: true, stdio: ["ignore", output, output, "ipc"],
    });
  } finally {
    closeSync(output);
  }

  let timeout;
  try {
    const message = await new Promise((resolve, reject) => {
      child.once("message", resolve);
      child.once("error", reject);
      child.once("exit", () => reject(new Error(`추천 예약 워커가 종료됐어요. 로그를 확인해 주세요. ${scheduleLog}`)));
      timeout = setTimeout(() => reject(new Error(`추천 예약 워커 기동을 확인하지 못했어요. ${scheduleLog}`)), 10_000);
    });
    console.log(message === "already-running"
      ? "추천 예약 워커가 이미 기동 중이에요."
      : `추천 예약 워커를 시작했어요. (PID ${child.pid})`);
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    clearTimeout(timeout);
    if (child.connected) child.disconnect();
    child.unref();
  }
}

async function stopLegacyWorker() {
  // The previous daemon has no stop protocol. Taking its recommendation lock lets the batch finish first.
  let release;
  while (isWorkerRunning() && !(release = tryAcquireRecommendationLock())) await delay(250);
  if (!release) return;
  try {
    if (!isWorkerRunning()) return;
    const owners = spawnSync("/usr/sbin/lsof", ["-t", "--", join(stateDir, workerLockName)], { encoding: "utf8" });
    if (owners.error) throw owners.error;
    const pids = owners.stdout.trim().split(/\s+/).map(Number).filter((pid) => Number.isSafeInteger(pid) && pid > 1);
    const daemons = pids.filter((pid) => {
      const info = spawnSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8" });
      if (info.error) throw info.error;
      return info.status === 0 && info.stdout.trim().endsWith(` ${workerArgs[1]} --scheduled --daemon`);
    });
    if (daemons.length !== 1) {
      if (!isWorkerRunning()) return;
      throw new Error("기존 예약 워커의 프로세스를 확인하지 못했어요.");
    }
    const [pid] = daemons;
    try { process.kill(pid, "SIGTERM"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
    const deadline = performance.now() + 5000;
    while (isWorkerRunning()) {
      if (performance.now() >= deadline) throw new Error("기존 예약 워커가 아직 종료되지 않았어요.");
      await delay(100);
    }
  } finally {
    release();
  }
}

async function stopWorker() {
  if (!isWorkerRunning()) {
    console.log("추천 예약 워커가 이미 정지 상태예요.");
    return;
  }
  let response = await requestWorker("stop");
  const deadline = performance.now() + 3000;
  while (response === null && isWorkerRunning() && performance.now() < deadline) {
    await delay(100);
    response = await requestWorker("stop");
  }
  if (response === "") await stopLegacyWorker();
  else if (response !== "stopped" && isWorkerRunning()) throw new Error("추천 예약 워커가 종료 요청을 확인하지 못했어요.");
  console.log("추천 예약 워커를 종료했어요.");
}

export async function scheduleCommand([command, ...args]) {
  if (command === "start" && !args.length) return startWorker();
  if (command === "stop" && !args.length) return stopWorker();
  if (command === "run" && !args.length) {
    const result = spawnSync(process.execPath, workerArgs, { cwd: appRoot, stdio: "inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? (result.signal === "SIGINT" ? 130 : 1);
    return;
  }
  if (command === "status" && !args.length) {
    const { time, enabled } = readSchedule();
    console.log(`추천 예약 ${time} (한국 시간) · ${enabled ? "예약 활성" : "예약 비활성"} · 워커 ${isWorkerRunning() ? "기동 중" : "정지"}`);
    console.log(`예약 로그 ${scheduleLog}`);
    return;
  }
  if (command !== "set") throw new Error("./babycare schedule --help에서 사용법을 확인해 주세요.");
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: { time: { type: "string" } } });
  const [toggle] = positionals;
  const setTime = typeof values.time === "string" && scheduleTimePattern.test(values.time) && positionals.length === 0;
  const setEnabled = values.time === undefined && positionals.length === 1 && ["enable", "disable"].includes(toggle);
  if (!setTime && !setEnabled) throw new Error("set --time HH:MM 또는 set enable / disable을 사용해 주세요.");
  if (process.platform !== "darwin") throw new Error("예약 설정은 iMac에서 실행해 주세요.");

  const next = withScheduleSettingsLock(() => {
    const current = readSchedule();
    const next = setTime ? { ...current, time: values.time } : { ...current, enabled: toggle === "enable" };
    writeSchedule(next);
    return next;
  });
  await requestWorker();
  console.log(`추천 예약 ${next.time} (한국 시간) · ${next.enabled ? "예약 활성" : "예약 비활성"}`);
}
