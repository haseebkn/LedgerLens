import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function fingerprint(paths: string[], read: (path:string) => string) {
  const hash = createHash("sha256");
  for (const path of paths.map(p => p.replaceAll("\\","/")).sort()) {
    hash.update(path).update("\0").update(read(path).replaceAll("\r\n","\n")).update("\0");
  }
  return hash.digest("hex");
}

function sources(directory:string) {
  return readdirSync(directory,{recursive:true,encoding:"utf8"})
    .filter(p => /\.(ts|sql)$/.test(p) && !p.endsWith(".test.ts"));
}

export function sourceVersions() {
  const src = join(import.meta.dirname,"../src");
  const evals = import.meta.dirname;
  const files = sources(evals).filter(p => !/^(?:reports|audit)[\\/]/.test(p));
  // Shared scoring inputs belong in the evaluator identity even when their
  // implementation is also used by the agent.
  files.push("../../package-lock.json", "../src/lib/grounding.ts", "../src/lib/citations.ts",
    "../src/lib/claim-arithmetic.ts", "../src/lib/warehouse-evidence.ts", "../src/lib/lookup-evidence.ts",
    "../src/advisor/queries.ts", "../src/advisor/sql-guard-pg.ts", "../src/lib/portfolio-arithmetic.ts", "../src/lib/thread-evidence.ts", "../src/advisor/document-excerpt.ts",
    "../src/lib/request-context.ts", "../src/config.ts");
  const agentFiles = [...sources(src), "../../package-lock.json", "../package.json"];
  return {
    agentVersion:fingerprint(agentFiles,p => readFileSync(join(src,p),"utf8")),
    evaluatorVersion:fingerprint(files,p => readFileSync(join(evals,p),"utf8")),
  };
}
