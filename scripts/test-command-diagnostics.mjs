import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { createRecoveryTracker, failureDiagnostic, displayCommand } from "./command-diagnostics.mjs";
import { buildUiHtml } from "../sidecars/subagent_viz/ui.mjs";

test("Only standalone instruction-file probes with confirmed empty output are muted", () => {
  const cmd = "rtk rg --files -g AGENTS.md -g '!target'";
  const probe = { command: cmd, exitCode: 1, aggregatedOutput: "" };
  const recorded = "pwsh.exe -Command 'rtk rg --files -g AGENTS.md -g '\"'!target'\"";
  assert.equal(failureDiagnostic({ ...probe, command: recorded }).state, "no_match");
  for (const command of [cmd, 'pwsh -Command "' + cmd + '"', ["rg", "--files", "-g", "AGENTS.md"]]) {
    assert.equal(failureDiagnostic({ ...probe, command }).state, "no_match");
  }
  for (const changes of [
    { exitCode: 2 }, { aggregatedOutput: undefined }, { aggregatedOutput: "rg: missing file" },
    { stderr: "fatal: error" }, { command: "rg required src" }, { command: "cargo test" },
    { command: "Get-Content missing; " + cmd }, { command: cmd + "\nexit 1" },
    { command: cmd + " | findstr foo" }, { command: cmd + " && npm test" },
  ]) assert.equal(failureDiagnostic({ ...probe, ...changes }).state, "failed");
  assert.equal(failureDiagnostic({ ...probe, exitCode: 0 }), undefined);
});

test("Failure details retain long commands but exclude secrets and arbitrary output", () => {
  const command = "pwsh -Command " + "echo x; ".repeat(300) + "cargo test";
  const diag = failureDiagnostic({
    command, exit_code: 101,
    aggregated_output: "source code\nerror: token=abcd\nerror: sk-example987654321\n\u001b[31merror[E1234]: invalid type\u001b[0m\n",
  });
  assert.equal(diag.command, command);
  assert.equal(diag.summary, "error[E1234]: invalid type");
  assert.equal(displayCommand("curl -H 'Authorization: Bearer abc'"), "[redacted]");
  assert.equal(displayCommand("curl https://user:pass@example.org"), "[redacted]");
  const huge = displayCommand(command.repeat(15));
  assert.ok(huge.length <= 16_384 && huge.endsWith("cargo test") && huge.includes("[…]"));
});

test("Recovery requires a later start and exact command and working directory", () => {
  const track = createRecoveryTracker();
  const trace = [];
  const command = "node --test " + "a/".repeat(330) + "a.js";
  const diagnostic = failureDiagnostic({ command, exitCode: 1 });
  const start = itemId => track({ kind: "commandExecution", phase: "started", itemId }, trace);
  const end = (itemId, cmd, cwd, failure) => track({
    kind: "commandExecution", phase: "completed", itemId, diagnostic: failure,
    commandResult: { command: cmd, outcome: failure ? "exit=1" : "exit=0" },
  }, trace, cwd);
  start("overlap");
  end("first", command, "a", diagnostic);
  trace.push({ diagnostic });
  end("overlap", command, "a");
  end("unknown", command, "a");
  start("wrong-dir");
  end("wrong-dir", command, "b");
  start("different");
  end("different", command + "x", "a");
  assert.equal(diagnostic.state, "failed");
  start("retry");
  end("retry", command, "a");
  assert.equal(diagnostic.state, "recovered");
});

test("Generated console shows original exit codes and escapes diagnostic details", () => {
  const script = buildUiHtml().split("<script>")[1].split("</script>")[0];
  new vm.Script(script);
  const context = vm.createContext({});
  vm.runInContext(script.match(/function esc\(str\)[\s\S]*?\n    }/)[0] +
    script.slice(script.indexOf("function commandBadge"), script.indexOf("function renderProcessTimelineBox")), context);
  context.renderMarkdown = context.esc;
  const html = context.renderProcessStepHtml({ kind: "cmd", text: '"C:\\Windows\\pwsh.exe" -Command "rg foo"' });
  assert.match(html, / · rg foo/);
  assert.equal(context.commandBadge({ exitCode: 1 }).cls, "b-err");
  for (const [state, label] of [["no_match", "未匹配"], ["recovered", "重跑成功"]]) {
    const step = { exitCode: 1, diagnostic: { state, command: "<img>", summary: "<script>" } };
    assert.equal(context.commandBadge(step).label, label + " · exit=1");
    assert.match(context.commandDetails(step), /&lt;img&gt;.*&lt;script&gt;/);
  }
});

import { reviewDiagnostic } from "./command-diagnostics.mjs";
import { classifyTestCommand, isTestLikeCommand } from "./workflow-guards.mjs";
import { captureGitSnapshot, collectFrozenGitDiff } from "./git-worktree.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

test("PowerShell encoding setup and standalone test evidence", () => {
  const head = '"C:\\Program Files\\PowerShell\\pwsh.exe" -Command \'$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)';
  for (const separator of ["\n","\r\n","; "]) {
    for (const cmd of ["node --test tests/parameter-library.test.ts","rtk cargo test"]) {
      const actual = head + separator + cmd + "'";
      assert.equal(classifyTestCommand(actual).key, classifyTestCommand(cmd).key);
      assert.ok(!isTestLikeCommand(head + separator + cmd + "\nexit 0'"));
    }
  }
  assert.ok(!isTestLikeCommand("$OutputEncoding = $(bad); npm test"));
  assert.equal(reviewDiagnostic("unrecognized configuration setting").type, "warning");
  assert.equal(reviewDiagnostic("error").type, "error");
  assert.doesNotMatch(reviewDiagnostic("error: token=abcde123456789").text, /abcde/);
});

test("wait slices distinguish live and unknown jobs; ignored outputs keep audit coverage", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"hub-telemetry-"));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const db = new DatabaseSync(path.join(root,"hub-state.sqlite"));
  db.exec("create table jobs(job_id,status,data_json); create table pruned_jobs(job_id,pruned_at_ms); insert into jobs values('live','running','{}')");
  db.close();
  const wait = job => spawnSync(process.execPath, ["scripts/wait-job.mjs","--data-dir",root,"--job",job,"--slice","--timeout","0.05"], { encoding:"utf8" });
  assert.equal(JSON.parse(wait("live").stdout).status,"running");
  assert.equal(wait("unknown").status,2);
  const git = (...args) => execFileSync("git", args, {cwd:root});
  git("init","-q");
  fs.writeFileSync(path.join(root,".gitignore"),"target/\n");
  fs.writeFileSync(path.join(root,"source.js"),"old\n");
  git("add",".gitignore","source.js");
  git("-c","user.email=test@example.org","-c","user.name=Test","commit","-qm","base");
  const beforeSnapshot = await captureGitSnapshot(root);
  fs.mkdirSync(path.join(root,"target"));
  for(let i=0;i<90;i++) fs.writeFileSync(path.join(root,"target",String(i)),"output");
  fs.writeFileSync(path.join(root,"source.js"),"new\n");
  const result = await collectFrozenGitDiff(root, null, {beforeSnapshot});
  assert.match(result.diffStat,/Ignored files/);
  assert.ok(result.allChangedFiles.some(f => f.status === "!!"));
  assert.deepEqual(result.changedFiles.map(f => f.path),["source.js"]);
});
