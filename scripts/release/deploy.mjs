// GitHub Actions invokes deploy and rollback as separate steps so a failed
// external smoke process can still restore both parts of a release.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { preflight } from "./preflight.mjs";

function awsCli(service, operation, ...args) {
  try {
    const output = execFileSync("aws", [service, operation, ...args, "--no-cli-pager", "--output", "json"], {
      encoding: "utf8", timeout: operation === "wait" ? 660000 : 180000, stdio: ["ignore", "pipe", "pipe"],
    });
    return output.trim() ? JSON.parse(output) : {};
  } catch {
    // Neither raw CLI output nor a Lambda configuration belongs in the log.
    throw new Error(`AWS command failed (${service} ${operation}).`);
  }
}

function files(dir, prefix = "") {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap(entry => {
    const name = prefix + entry.name;
    if (entry.isDirectory()) return files(dir, name + "/");
    if (!entry.isFile() || !/^[\w./-]+$/.test(name)) throw new Error("Unexpected web asset");
    return [name];
  });
}

async function verifyFile(fetchImpl, url, bytes) {
  const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(15000) });
  if (!response.ok || !Buffer.from(await response.arrayBuffer()).equals(bytes)) {
    throw new Error(`CloudFront did not serve the expected file at ${url}`);
  }
}

export function release(env, aws = awsCli, fetchImpl = fetch, dist = "web/dist") {
  const { RELEASE_ID: id, WEB_BUCKET: web, ARTIFACTS_BUCKET: artifacts,
    LAMBDA_FUNCTION_NAME: fn, CLOUDFRONT_DISTRIBUTION_ID: distribution, APP_URL: origin } = env;
  if (!/^[a-f0-9]{40}-\d+-\d+$/.test(id) || !id.startsWith(env.COMMIT_SHA + "-")) {
    throw new Error("Expected a commit SHA, workflow run and attempt");
  }
  const key = "releases/" + id;
  const checkpoint = join(env.RUNNER_TEMP, id + ".json");
  const oldFile = join(env.RUNNER_TEMP, id + ".html");
  const index = join(dist, "index.html");
  const target = ["--function-name", fn];
  const alias = [...target, "--name", "live"];
  const entry = ["--bucket", web, "--key", "index.html"];
  const saveIndex = (path, etag) => aws("s3api", "put-object", ...entry, "--body", path,
    "--content-type", "text/html; charset=utf-8", "--cache-control", "no-cache",
    ...(etag ? ["--if-match", etag] : ["--if-none-match", "*"]));

  function currentAlias() {
    const result = aws("lambda", "get-alias", ...alias);
    if (!/^[1-9]\d*$/.test(result.FunctionVersion) || !result.RevisionId ||
        Object.keys(result.RoutingConfig?.AdditionalVersionWeights ?? {}).length) {
      throw new Error("Expected one live Lambda version with a revision ID.");
    }
    return result;
  }
  function switchAlias(version, revision) {
    aws("lambda", "update-alias", ...alias, "--function-version", version, "--revision-id", revision);
  }
  function invalidate() {
    const args = ["--distribution-id", distribution];
    const { Invalidation } = aws("cloudfront", "create-invalidation", ...args, "--paths", "/", "/index.html");
    aws("cloudfront", "wait", "invalidation-completed", ...args, "--id", Invalidation.Id);
  }
  function inventory() {
    const { Contents = [] } = aws("s3api", "list-objects-v2", "--bucket", web);
    const current = Contents.find(file => file.Key === "index.html");
    if (current && !current.ETag) throw new Error("Missing index ETag");
    return { contents: Contents, etag: current?.ETag };
  }

  async function deploy() {
    const revision = preflight(aws, env);
    const previous = currentAlias();
    const { contents, etag } = inventory();
    const html = readFileSync(index);
    const assets = files(dist).filter(name => name !== "index.html");
    const size = contents.reduce((n, f) => n + f.Size, 0) +
      assets.reduce((n, file) => n + readFileSync(join(dist, file)).length, html.length);
    if (env.DEPLOY_PROFILE === "portfolio" && size > 64 * 1024 * 1024) {
      throw new Error("Review old web releases before exceeding the 64 MiB portfolio storage allowance.");
    }
    if (contents.some(file => file.Key.startsWith(key + "/")) ||
        !assets.some(file => file.endsWith(".js") && html.includes(`/${key}/${file}`))) {
      throw new Error("Expected a new release path and matching Vite asset prefix.");
    }
    if (etag) aws("s3api", "get-object", ...entry, "--if-match", etag, oldFile);

    // Content at existing asset URLs is never overwritten or deleted.
    aws("s3", "cp", dist, `s3://${web}/${key}/`, "--recursive", "--exclude", "index.html",
      "--no-follow-symlinks", "--cache-control", "public,max-age=31536000,immutable", "--only-show-errors");
    const zip = key + "/agent.zip";
    aws("s3api", "put-object", "--bucket", artifacts, "--key", zip, "--if-none-match", "*",
      "--body", join(env.RUNNER_TEMP, id + ".zip"));
    const version = aws("lambda", "update-function-code", ...target, "--s3-bucket", artifacts,
      "--s3-key", zip, "--publish", "--revision-id", revision, "--query", "Version");
    if (!/^[1-9]\d*$/.test(version) || version === previous.FunctionVersion) {
      throw new Error("Expected a new numbered Lambda version.");
    }
    aws("lambda", "wait", "function-updated", ...target);

    const state = {
      id, web, artifacts, fn, distribution, origin, previous: previous.FunctionVersion, version,
      candidateIndex: html.toString("base64"),
      previousIndex: etag ? readFileSync(oldFile).toString("base64") : null,
    };
    const manifest = join(env.RUNNER_TEMP, id + ".pending");
    writeFileSync(manifest, JSON.stringify(state), { flag: "wx" });
    aws("s3api", "put-object", "--bucket", artifacts, "--key", key + "/rollback.json",
      "--body", manifest, "--if-none-match", "*");
    console.log(`Recovery snapshot at s3://${artifacts}/${key}/rollback.json. Previous version ${state.previous}.`);
    // Arm recovery before either switch. A timeout can follow a successful write.
    writeFileSync(checkpoint, JSON.stringify(state), { flag: "wx" });
    switchAlias(version, previous.RevisionId);
    saveIndex(index, etag);
    invalidate();
    await verifyFile(fetchImpl, origin + "/", html);
    for (const file of assets) {
      await verifyFile(fetchImpl, `${origin}/${key}/${file}`, readFileSync(join(dist, file)));
    }
    if (currentAlias().FunctionVersion !== version) throw new Error("Live version changed during deployment");
    console.log(`Verified frontend and Lambda version ${version}.`);
  }

  async function restore(snapshot) {
    const state = JSON.parse(readFileSync(snapshot, "utf8"));
    if (state.id !== id || state.web !== web || state.artifacts !== artifacts || state.fn !== fn ||
        state.distribution !== distribution || state.origin !== origin ||
        !/^[1-9]\d*$/.test(state.previous) || !/^[1-9]\d*$/.test(state.version) ||
        typeof state.candidateIndex !== "string" ||
        !(state.previousIndex === null || typeof state.previousIndex === "string")) {
      throw new Error("Recovery target changed or snapshot is invalid.");
    }
    const live = currentAlias();
    if (live.FunctionVersion !== state.previous && live.FunctionVersion !== state.version) {
      throw new Error("Refusing to replace an unrelated live Lambda version.");
    }
    const previous = state.previousIndex === null ? null : Buffer.from(state.previousIndex, "base64");
    const failures = [];
    try {
      if (live.FunctionVersion === state.version) switchAlias(state.previous, live.RevisionId);
      if (currentAlias().FunctionVersion !== state.previous) throw new Error("Alias restoration failed");
    } catch (error) {
      failures.push(error);
    }
    try {
      const { etag } = inventory();
      const current = join(env.RUNNER_TEMP, id + ".current");
      if (etag) aws("s3api", "get-object", ...entry, "--if-match", etag, current);
      const currentBytes = etag ? readFileSync(current) : null;
      const unchanged = previous && currentBytes && previous.equals(currentBytes);
      if (currentBytes && !unchanged && !currentBytes.equals(Buffer.from(state.candidateIndex, "base64"))) {
        throw new Error("Refusing to replace an unrelated frontend.");
      }
      if (previous && !unchanged) {
        writeFileSync(oldFile, previous);
        saveIndex(oldFile, etag);
      } else if (!previous && etag) {
        aws("s3api", "delete-object", ...entry, "--if-match", etag);
      }
      invalidate();
      if (previous) await verifyFile(fetchImpl, origin + "/", previous);
      else if (inventory().etag) throw new Error("Failed to restore the initial empty site");
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) throw new AggregateError(failures, "Rollback incomplete. Inspect the private recovery snapshot.");
    console.log(`Restored Lambda version ${state.previous} and the previous frontend state.`);
  }
  return {
    deploy,
    // The failure handler is a no-op until this runner has armed recovery.
    async rollback() {
      if (existsSync(checkpoint)) await restore(checkpoint);
    },
    // Explicit operator recovery after a runner is lost. No rebuild needed.
    async recover() {
      const snapshot = join(env.RUNNER_TEMP, id + ".download");
      aws("s3api", "get-object", "--bucket", artifacts, "--key", key + "/rollback.json", snapshot);
      await restore(snapshot);
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const action = process.argv[2];
  if (action === "check") {
    preflight(awsCli, process.env);
    console.log("The release preflight passed. No AWS resources were changed.");
  } else {
    if (!["deploy", "rollback", "recover"].includes(action)) throw new Error("Expected check, deploy, rollback or recover");
    await release(process.env)[action]();
  }
}
