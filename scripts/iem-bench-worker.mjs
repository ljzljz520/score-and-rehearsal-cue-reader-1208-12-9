import { parentPort } from "node:worker_threads";
import { runSeatLoadInProcess } from "../src/iem-bench.mjs";

parentPort.on("message", (message) => {
  if (!message || message.type !== "run") return;
  try {
    const result = runSeatLoadInProcess({
      seats: message.seats ?? 6,
      seatStart: message.seatStart ?? 1,
      beats: message.beats ?? 200,
      textChars: message.textChars ?? 24,
      seed: message.seed ?? 20251211,
    });
    parentPort.postMessage({ type: "result", id: message.id, workerId: message.workerId, result });
  } catch (err) {
    parentPort.postMessage({ type: "error", id: message.id, workerId: message.workerId, error: err?.stack ?? String(err) });
  }
});
