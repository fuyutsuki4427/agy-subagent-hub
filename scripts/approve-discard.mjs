import { createInterface } from "node:readline/promises";
import path from "node:path";
import os from "node:os";
import { createStateStore } from "./state-store.mjs";
import { discardIdentity, grantDiscard } from "./discard-approval.mjs";

if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error("Interactive user terminal required.");
const [, , jobId, folder] = process.argv;
if (!jobId) throw Error("Usage: node scripts/approve-discard.mjs JOB_ID [DATA_DIR]");
const dataDir = path.resolve(folder || process.env.SUBAGENT_HUB_DATA_DIR || path.join(os.homedir(),".gemini/antigravity/plugin_data/subagent-hub"));
const store = createStateStore({ dataDir });
const writer = store.getJob(jobId);
const identity = await discardIdentity(writer);
console.log("授权丢弃将永久删除该工作树中的修改、未提交文件和忽略文件。请先核对并备份。");
console.log(identity.path, writer.status, identity.snapshot);
const rl = createInterface({input: process.stdin, output: process.stdout});
try {
  const input = await rl.question("输入 DISCARD " + jobId + " 授权一次清理，其他输入取消。 ");
  if (input === "DISCARD " + jobId) {
    grantDiscard(dataDir, identity);
    console.log("已授权本次快照，五分钟内有效。此命令未删除文件。");
  } else console.log("已取消。");
} finally { rl.close(); }
