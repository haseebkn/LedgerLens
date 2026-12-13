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
  files.push("../../package-lock.json");
  return {
    agentVersion:fingerprint(sources(src),p => readFileSync(join(src,p),"utf8")),
    evaluatorVersion:fingerprint(files,p => readFileSync(join(evals,p),"utf8")),
  };
}
