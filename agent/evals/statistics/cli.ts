import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { EvalReport } from "../types.js";
import { blindReviews, calibrate } from "./calibration.js";
import { compareRuns, summarizeRuns } from "./index.js";

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // A native JSON syntax error can contain a snippet of private evidence.
    throw new Error("Cannot read JSON file " + path);
  }
}

function readReports(paths: string[]) {
  return paths.map(path => readJson(path) as EvalReport);
}

function main([command, ...args]: string[]) {
  switch (command) {
    case "summary":
      return args[0] === "--legacy" ? summarizeRuns(readReports(args.slice(1)), {legacy:true}) :
        summarizeRuns(readReports(args));
    case "compare": {
      const split = args.indexOf("--candidate");
      if (args[0] !== "--baseline" || split < 2 || split === args.length - 1) {
        throw new Error("Supply --baseline old.json [...] --candidate new.json [...].");
      }
      const result = compareRuns(readReports(args.slice(1, split)), readReports(args.slice(split + 1)));
      // A comparison cannot grant clearance from absence of an alarm.
      process.exitCode = result.regression === true ? 1 : 3;
      return result;
    }
    case "blind": {
      const { values, positionals } = parseArgs({
        args, allowPositionals: true,
        options: { out: { type: "string" }, count: { type: "string", default: "40" } },
      });
      if (!values.out) throw new Error("Specify --out with a new private file path.");
      const sheet = blindReviews(readReports(positionals), Number(values.count));
      writeFileSync(values.out, JSON.stringify(sheet, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      return { requested: sheet.requested, sampled: sheet.reviews.length };
    }
    case "calibrate": {
      const { values, positionals } = parseArgs({
        args, allowPositionals: true, options: { labels: { type: "string" } },
      });
      if (!values.labels) throw new Error("Specify --labels with the human review sheet.");
      return calibrate(readReports(positionals), readJson(values.labels));
    }
    default:
      throw new Error("Choose summary, compare, blind or calibrate.");
  }
}

try {
  console.log(JSON.stringify(main(process.argv.slice(2)), null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Invalid evaluation input.");
  process.exitCode = 2;
}
