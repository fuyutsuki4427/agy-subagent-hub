import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadPolicy } from "./execution-policy.mjs";
import { sanitizedGitEnv } from "./git-worktree.mjs";
import { prepareInputs } from "./worktree-environment.mjs";
import { batchResult, MAX_RESPONSE_BYTES, pagedResult } from "./job-protocol.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-inputs-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, "origin");
  const target = path.join(root, "target");
  const git = (...args) => execFileSync("git", args, { cwd: origin, env: sanitizedGitEnv(), windowsHide: true, stdio: "pipe" });
  fs.mkdirSync(origin);
  git("init");
  fs.writeFileSync(path.join(origin, ".gitignore"), "node_modules/\nprivate/\n");
  fs.writeFileSync(path.join(origin, "package.json"), '{"type":"module"}');
  fs.writeFileSync(path.join(origin, "run.test.js"), "import { data } from 'three'; import {readFileSync} from 'node:fs'; if (readFileSync('private/dictionary.json','utf8') !== data) throw Error('fixture mismatch');");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "commit", "-m", "base");
  git("worktree", "add", "--detach", target);
  fs.mkdirSync(path.join(origin, "node_modules/three"), { recursive: true });
  fs.writeFileSync(path.join(origin, "node_modules/three/package.json"), '{"type":"module","main":"index.js"}');
  fs.writeFileSync(path.join(origin, "node_modules/three/index.js"), "export const data = '{}';");
  fs.mkdirSync(path.join(origin, "private"));
  fs.writeFileSync(path.join(origin, "private/dictionary.json"), "{}");
  fs.writeFileSync(path.join(origin, "private/other.json"), "excluded");
  return { origin, target, inputs: ["private/dictionary.json", "node_modules"] };
}

test("Strict Node tests infer project dependencies in preview and temporary required-mode preparation", async t => {
  const { origin, target } = fixture(t);
  const verification = { strictVerification: true, verificationCommands: ["node --test tests/*.test.js"] };
  const manifest = JSON.stringify({ dependencies: { three: "1" }, optionalDependencies: { optional: "1" } });
  for (const dir of [origin, target]) fs.writeFileSync(path.join(dir, "package.json"), manifest);
  const denied = await previewEnvironment(origin, {}, verification);
  assert.deepEqual(denied.missing, ["node_modules"]);
  await assert.rejects(prepareInputs({ origin, target, verification }), /node_modules.*worktreeInputs/);
  const grant = { worktreeInputs: ["node_modules"], worktreeInputMode: "required" };
  const preview = await previewEnvironment(origin, grant, verification);
  assert.deepEqual(preview.errors, []);
  assert.deepEqual(preview.required, ["node_modules"]);
  const prepared = await prepareInputs({ origin, target, verification, mode: "required", inputs: grant.worktreeInputs });
  assert.deepEqual(prepared.report.required, preview.required);
  assert.ok(fs.existsSync(path.join(target, "node_modules/three/index.js")));
  await prepared.cleanup();
  assert.ok(!fs.existsSync(path.join(target, "node_modules")));
  fs.unlinkSync(path.join(origin, "node_modules/three/package.json"));
  await assert.rejects(prepareInputs({ origin, target, verification, inputs: grant.worktreeInputs }), /Restore dependencies.*three/);
});

test("Node inference respects narrow inputs, non-Node tests and optional verification", async t => {
  const { origin } = fixture(t);
  fs.writeFileSync(path.join(origin, "package.json"), JSON.stringify({ devDependencies: { three: "1" } }));
  const args = { strictVerification: true, verificationCommands: ["npm.cmd test"] };
  assert.deepEqual((await previewEnvironment(origin, {}, args)).missing, ["node_modules"]);
  for (const overrides of [{ strictVerification: false }, { verificationCommands: ["go test ./..."] },
    { verificationCommands: ["echo npm test"] }, { verificationCommands: ["node --test && npm test"] }]) {
    assert.deepEqual((await previewEnvironment(origin, {}, { ...args, ...overrides })).required, []);
  }
  const requiredInputs = ["node_modules/three/index.js"];
  const narrow = await previewEnvironment(origin, { worktreeInputs: requiredInputs }, { ...args, requiredInputs });
  assert.deepEqual(narrow.required, requiredInputs);
  assert.deepEqual(narrow.errors, []);
});

test("Only explicit project input paths, without aliases, traversal or overlap", () => {
  for (const inputs of [["../private"], [".git/config"], ["C:/temp"], ["private\\key"], ["*"], ["."],
    ["aux.txt"], ["folder./file"], ["node_modules", "NODE_MODULES/p"], ["/tmp"], ["sub:file"], Array(25).fill("f")]) {
    const value = { projects: [{ cwd: os.tmpdir(), worktreeInputs: inputs }] };
    assert.throws(() => loadPolicy({ SUBAGENT_POLICY_JSON: JSON.stringify(value) }));
  }
});

test("Real detached Node tests fail without inputs, then pass in isolated copies and leave a clean tree", async t => {
  const setup = fixture(t);
  const { origin, target } = setup;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // allow an actual nested node --test invocation
  const run = () => execFileSync(process.execPath, ["--test", "run.test.js"], { cwd: target, env, stdio: "pipe", windowsHide: true });
  assert.throws(run, err => /ERR_MODULE_NOT_FOUND|Cannot find package/.test(err.stdout.toString()));
  const initial = await prepareInputs({ origin, target });
  assert.equal(initial.report.files, 0);
  assert.match(initial.report.warnings[0], /node_modules/);
  const prepared = await prepareInputs({ ...setup, required: ["private/dictionary.json", "node_modules/three"] });
  assert.equal(prepared.report.files, 3);
  assert.equal(fs.existsSync(path.join(target, "private/other.json")), false);
  assert.match(run().toString(), /pass 1/);
  await prepared.cleanup();
  for (const name of ["private", "node_modules"]) assert.equal(fs.existsSync(path.join(target, name)), false);
  assert.equal(fs.readFileSync(path.join(origin, "private/dictionary.json"), "utf8"), "{}");
});

test("On-demand worktree inputs select two four-byte files from 152 and no implicit extras", async t => {
  const setup = fixture(t);
  const { origin, target } = setup;
  fs.writeFileSync(path.join(origin, "node_modules/three/index.js"), "{}");
  for (let i = 0; i < 149; i++) fs.writeFileSync(path.join(origin, "node_modules", "extra" + i), "unused");
  const legacy = await prepareInputs(setup);
  assert.equal(legacy.report.files, 152);
  await legacy.cleanup();
  const required = ["node_modules/three/index.js", "private/dictionary.json", "package.json"];
  const limited = await prepareInputs({ ...setup, mode: "required", required });
  assert.equal(limited.report.files, 2);
  assert.equal(limited.report.bytes, 4);
  assert.ok(limited.report.fingerprint);
  await limited.cleanup();
  assert.equal((await prepareInputs({ ...setup, mode: "required" })).report.files, 0);
  await assert.rejects(prepareInputs({ origin, target, mode: "required", required }), /not authorized/);
  assert.equal(fs.existsSync(path.join(target, "node_modules")), false);
});

test("Never overwrite existing files, copy nonignored inputs, or accept redirected directories", async t => {
  const setup = fixture(t);
  const { origin, target } = setup;
  await assert.rejects(prepareInputs({ ...setup, inputs: ["package.json"] }), /must be ignored/);
  await assert.rejects(prepareInputs({ ...setup, inputs: ["private"] }), /exact files/);
  await assert.rejects(prepareInputs({ ...setup, required: ["absent"] }), /Missing required/);
  assert.equal(fs.existsSync(path.join(target, "private")), false);
  fs.mkdirSync(path.join(target, "private"));
  const file = path.join(target, "private/dictionary.json");
  fs.writeFileSync(file, "preserve");
  await assert.rejects(prepareInputs(setup), /occupied/);
  assert.equal(fs.readFileSync(file, "utf8"), "preserve");
  fs.symlinkSync(path.join(origin, "private"), path.join(target, "other"), "junction");
  await assert.rejects(prepareInputs({ origin, target, required: ["other/other.json"] }), /Redirected/);
  fs.symlinkSync(path.join(origin, "private"), path.join(origin, "node_modules/link"), "junction");
  await assert.rejects(prepareInputs({ ...setup, inputs: ["node_modules"] }), /Redirected/);
  assert.equal(fs.existsSync(path.join(target, "node_modules")), false);
});

test("Changed or staged copies fail closed and original data is untouched", async t => {
  const setup = fixture(t);
  const { origin, target } = setup;
  const prepared = await prepareInputs(setup);
  fs.writeFileSync(path.join(target, "private/dictionary.json"), "worker edit");
  await assert.rejects(prepared.cleanup(), /input changed/);
  assert.equal(fs.readFileSync(path.join(target, "private/dictionary.json"), "utf8"), "worker edit");
  assert.equal(fs.readFileSync(path.join(origin, "private/dictionary.json"), "utf8"), "{}");
  const second = await prepareInputs({ ...setup, inputs: ["node_modules"] });
  execFileSync("git", ["add", "-f", "node_modules/three/index.js"], { cwd: target, env: sanitizedGitEnv(), windowsHide: true });
  await assert.rejects(second.cleanup(), /input changed/);
});

test("Paging keeps surrogate pairs intact and reports the actual first page after size fallback", () => {
  const text = "x".repeat(3999) + "🌿" + "z".repeat(250);
  const result = { _meta: { scout: true }, content: [{ type: "text", text }] };
  const first = JSON.parse(pagedResult("j", result).content[0].text);
  assert.equal(first.readWith.resultOffset, 3999);
  assert.throws(() => pagedResult("j", result, 4000), /boundary/);
  const saved = [];
  const response = batchResult({ results: [{ jobId: "big", output: "x".repeat(MAX_RESPONSE_BYTES) },
    { jobId: "j", output: text, preset: "scout" }] }, (...args) => saved.push(args));
  assert.equal(saved.length, 2);
  assert.deepEqual(saved[0], ["big", 0, 0, MAX_RESPONSE_BYTES]);
  assert.equal(response.structuredContent.unread[1].resultOffset, 3999);
  assert.ok(Buffer.byteLength(JSON.stringify(response)) <= MAX_RESPONSE_BYTES);
});

import { assertTrackedInputs, previewEnvironment } from "./worktree-environment.mjs";
import { resolveVerification, validateDelegateOptions } from "./delegate-policy.mjs";

test("Tracked read-only overlays are explicit, temporary and drift checked", async t => {
  const { origin, target } = fixture(t);
  const required = ["package.json"];
  const setup = { origin, target, required };
  const local = path.join(origin,required[0]), remote = path.join(target,required[0]);
  const base = fs.readFileSync(remote,"utf8");
  fs.writeFileSync(local,'{"fields":54}');
  const report = await previewEnvironment(origin, {}, {requiredInputs:[...required,"private/dictionary.json"]});
  assert.equal(report.errors.length,2);
  await assert.rejects(prepareInputs(setup),/Stale tracked/);
  const prepared = await prepareInputs({...setup,syncTrackedInputs:true});
  assert.equal(fs.readFileSync(remote,"utf8"),'{"fields":54}');
  await prepared.cleanup();
  assert.equal(fs.readFileSync(remote,"utf8"),base);
  fs.writeFileSync(local,'{"fields":55}');
  await assert.rejects(assertTrackedInputs(origin,prepared.report.tracked),/changed/);
  const changed = await prepareInputs({...setup,syncTrackedInputs:true});
  fs.writeFileSync(remote,"worker edit");
  await assert.rejects(changed.cleanup(),/input changed/);
  assert.equal(fs.readFileSync(remote,"utf8"),"worker edit");
  await assert.rejects(prepareInputs({...setup,syncTrackedInputs:true}),/existing worktree changes/);
});

test("Only host aliases expand to verifiable strict standalone commands", () => {
  const args = {verificationMode:"targeted",strictVerification:true,verificationCommands:["npm run calculator","npm test"]};
  const grant = {cwd:os.tmpdir(), verificationAliases:{"npm run calculator":"cargo build --release"}};
  assert.throws(()=>validateDelegateOptions(args),/verificationAliases/);
  const expanded = resolveVerification(args,grant);
  validateDelegateOptions(expanded);
  assert.deepEqual(expanded.verificationCommands,["cargo build --release","npm test"]);
  grant.verificationAliases["npm run calculator"]="cargo build && echo ok";
  assert.throws(()=>loadPolicy({SUBAGENT_POLICY_JSON:JSON.stringify({projects:[grant]})}),/independent/);
});
