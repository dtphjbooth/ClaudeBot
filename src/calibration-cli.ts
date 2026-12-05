// Run with: npm run calibration   (reads DATA_DIR, default ./data)
import path from "node:path";
import { calibrationReport } from "./calibration.js";

const dir = process.env.DATA_DIR || "./data";
const horizon = Number(process.env.CALIBRATION_HORIZON_MIN || 15);
console.log(calibrationReport(path.join(dir, "journal.jsonl"), path.join(dir, "prices.jsonl"), horizon));
