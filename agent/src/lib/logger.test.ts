import { it, expect } from "vitest";
import pino from "pino";
import { loggerOptions } from "./logger.js";

it("keeps request IDs but removes structured credentials, messages and proposal payloads", () => {
  let output = "";
  const log = pino({...loggerOptions,level:"info"}, {write(s: string) { output += s; }});
  log.info({ trace_id:"trace1",req:{headers:{authorization:"secret"}},question:"secret",
    proposal:{after:{email:"secret"}},toolEvidence:["secret"],data:{a:{b:{c:{token:"secret"}}}}, API_KEY:"secret", model:{payload:"secret"} });
  expect(JSON.parse(output).trace_id).toBe("trace1");
  expect(output).not.toContain("secret");
});
