import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import {
  claimDueSchedule, schedulePlan, scheduleSocket, tryAcquireLocalLock, tryAcquireRecommendationLock, workerLockName,
} from "./schedule-state.js";

// A short wall-clock recheck covers sleep and clock changes even if the timer pauses with the Mac.
const clockCheckMs = 10_000;
const busyDelayMs = 1000;
const pushCheckMs = 60_000;

export async function startScheduleDaemon(runScheduled, dispatchPush) {
  const releaseWorker = tryAcquireLocalLock(workerLockName);
  if (!releaseWorker) {
    process.send?.("already-running");
    return;
  }

  let timer;
  let active;
  let pushTimer;
  let pushActive;
  let stopping;
  const arm = (delay) => {
    if (!stopping) timer = setTimeout(reconcile, delay);
  };

  async function reconcile() {
    clearTimeout(timer);
    if (active || stopping) return;
    try {
      const now = new Date();
      const plan = schedulePlan(now);
      if (!plan) return;
      const remaining = plan.nextAt - now.getTime();
      if (remaining > 0) {
        arm(Math.min(remaining, clockCheckMs));
        return;
      }

      const release = tryAcquireRecommendationLock();
      if (!release) {
        arm(busyDelayMs);
        return;
      }
      active = (async () => {
        try {
          const date = claimDueSchedule();
          if (date) await runScheduled(date);
        } finally {
          release();
        }
      })();
      try {
        await active;
      } finally {
        active = undefined;
      }
      arm(0);
    } catch (error) {
      console.error(`추천 예약을 확인하지 못했어요. ${error.message}`);
      arm(clockCheckMs);
    }
  }

  async function reconcilePush() {
    pushActive = dispatchPush();
    try {
      await pushActive;
    } finally {
      pushActive = undefined;
      if (!stopping) pushTimer = setTimeout(reconcilePush, pushCheckMs);
    }
  }

  function stop() {
    clearTimeout(timer);
    clearTimeout(pushTimer);
    stopping ??= Promise.allSettled([active, pushActive]).then(() => {
      server.close();
      console.log("추천 예약 워커를 종료했어요.");
      releaseWorker();
    });
    return stopping;
  }

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let command = "";
    socket.setEncoding("utf8");
    socket.setTimeout(3000, () => socket.destroy());
    socket.on("error", (error) => console.error(`예약 제어 통신 오류. ${error.message}`));
    socket.on("data", (data) => {
      command += data;
      if (command.length > 4) socket.destroy();
    });
    socket.once("end", () => {
      if (command === "stop") {
        socket.setTimeout(0);
        void stop().then(() => socket.end("stopped"));
      } else {
        socket.end();
        if (!command) void reconcile();
      }
    });
  });
  try {
    const previousSocket = lstatSync(scheduleSocket, { throwIfNoEntry: false });
    if (previousSocket) {
      if (!previousSocket.isSocket()) throw new Error(`예약 통신 경로를 사용할 수 없어요. ${scheduleSocket}`);
      unlinkSync(scheduleSocket);
    }
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(scheduleSocket, resolve);
    });
    chmodSync(scheduleSocket, 0o600);
    console.log(`추천 예약 워커를 시작했어요. (PID ${process.pid})`);
    process.send?.("ready");
  } catch (error) {
    server.close();
    releaseWorker();
    throw error;
  }
  void reconcile();
  void reconcilePush();
}
