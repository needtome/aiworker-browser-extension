import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

function makeUpload(failureAt) {
  const bytes = Buffer.from("x"), sha256 = createHash("sha256").update(bytes).digest("hex");
  const file = { file_id: "A".repeat(40), name: "proof.txt", mime: "text/plain", size: bytes.length, sha256 };
  const events = [];
  const failure = Object.assign(new Error("browser connection lost"), {
    code: "ENVIRONMENT", stage: "ENVIRONMENT", retry: true, retry_at: "2026-11-08T12:00:00Z",
  });
  const driver = {
    url: async () => "https://example.test/upload",
    beginFileUpload: async () => { events.push("begin"); return "stream-1"; },
    appendFileUploadChunk: async () => { events.push("append"); if (failureAt === "append") throw failure; },
    finishFileUpload: async () => { events.push("finish"); if (failureAt === "finish") throw failure; return [{ name: file.name, size: file.size, mime: file.mime, sha256, hash_verified: true }]; },
    cancelFileUpload: async () => { events.push("cancel"); },
  };
  const program = { steps: [], procedures: { respond: [{ op: "upload", file_id: file.file_id, selector: 'input[type="file"]', submit: true }] } };
  const interpreter = new Interpreter({
    driver,
    program,
    job: { domains: ["example.test"], limits: { actions: 10 } },
    api: {
      uploadFile: async ({ file_id, offset }) => failureAt === "fetch"
        ? { error: "environment_unavailable", code: "ENVIRONMENT", retry: true, retry_at: "2026-11-08T12:00:00Z" }
        : ({ file, offset, next_offset: null, chunk: bytes.toString("base64"), chunk_sha256: sha256 }),
      permit: async () => ({ ok: true, key: "item-1" }),
    },
    human: new Pacing({ fast: true }),
  });
  interpreter.allowSubmit = true;
  return { interpreter, events, file };
}

const uploadStep = (file) => [{ op: "upload", file_id: file.file_id, selector: 'input[type="file"]', submit: true }];

test("stream upload preserves retry metadata when a chunk append hits an environment error", async () => {
  const { interpreter, events, file } = makeUpload("append");

  await assert.rejects(interpreter.run(uploadStep(file)), (error) => {
    assert.equal(error.code, "ENVIRONMENT");
    assert.equal(error.retry, true);
    assert.equal(error.retry_at, "2026-11-08T12:00:00Z");
    return true;
  });
  assert.deepEqual(events, ["begin", "append", "cancel"]);
});

test("stream upload preserves retry metadata from an environment error response", async () => {
  const { interpreter, events, file } = makeUpload("fetch");

  await assert.rejects(interpreter.run(uploadStep(file)), (error) => {
    assert.equal(error.code, "ENVIRONMENT");
    assert.equal(error.retry, true);
    assert.equal(error.retry_at, "2026-11-08T12:00:00Z");
    return true;
  });
  assert.deepEqual(events, [], "the upload must stop before beginning the browser stream");
});

test("stream upload finish preserves environment classification and records an uncertain outcome once", async () => {
  const { interpreter, events, file } = makeUpload("finish");

  await interpreter.sendApproved([{ key: "item-1", url: "https://example.test/post", reply: "Publish the attached file", data: {} }]);
  assert.equal(interpreter.failureError.code, "ENVIRONMENT");
  assert.equal(interpreter.failureError.retry, true);
  assert.equal(interpreter.failureError.retry_at, "2026-11-08T12:00:00Z");
  assert.deepEqual(interpreter.sent.map(({ key, outcome }) => ({ key, outcome })), [{ key: "item-1", outcome: "uncertain" }]);
  assert.deepEqual(events, ["begin", "append", "finish"], "a possibly completed finish is neither repeated nor cancelled");
});

test("a core restart or a short source failure is read again, a refusal of the file is not", async () => {
  for (const [make, calls] of [
    [() => Object.assign(new Error("503"), { status: 503, body: {} }), 3],
    [() => Object.assign(new Error("422"), { status: 422, body: { error: "bad_type", stage: "source_fetch" } }), 3],
    [() => Object.assign(new Error("422"), { status: 422, body: { error: "bad_type", stage: "file_upload" } }), 1],
    [() => Object.assign(new Error("422"), { status: 422, body: { error: "host_not_allowed", stage: "task_host" } }), 1],
  ]) {
    const { interpreter, file } = makeUpload("none");
    const read = interpreter.api.uploadFile; let n = 0;
    interpreter.api.uploadFile = async (request) => { if (++n <= 2) throw make(); return read(request); };
    if (calls === 3) await interpreter.run(uploadStep(file)); else await assert.rejects(interpreter.run(uploadStep(file)));
    assert.equal(n, calls);
  }
  const { interpreter, file } = makeUpload("none");
  let n = 0;
  interpreter.api.uploadFile = async () => { n++; throw Object.assign(new Error("503"), { status: 503, body: {} }); };
  await assert.rejects(interpreter.run(uploadStep(file)), /upload_failed/);
  assert.equal(n, 4, "the retries are bounded");
});
