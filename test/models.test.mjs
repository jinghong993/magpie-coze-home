import assert from "node:assert/strict";
import test from "node:test";
import { inference, readInferenceModels } from "../src/inference.mjs";
import {
  directModels, resolveProject, resolveProjectScope, routeOfModel,
} from "../src/models.mjs";

const signal = new AbortController().signal;
const row = (id, name, extra = {}) => ({
  model_id: id, show_name: name, model_name: name, input_types: [1, 2, 3], is_offline: false,
  config_param: [{ name: "temperature" }, { name: "thinking_type" }, { name: "max_tokens" }], ...extra,
});
const projectRow = (id, name, extra = {}) => ({
  name: id, display_name: name, capability: ["推理能力"], is_available: true,
  has_model_access: true, is_pending_offline: false, ...extra,
});

test("latest existing project is the default direct-inference scope", async () => {
  delete process.env.COZE_PROJECT_ID;
  assert.equal(await resolveProject("scope-a", signal, {
    listProjects: async () => [
      { id: "7000000000000000001", name: "helper bot" },
      { id: "7000000000000000002", name: "latest", type: "web", project_type: "general" },
      { id: "7000000000000000003", name: "fallback" },
    ],
  }), "7000000000000000002");
  process.env.COZE_PROJECT_ID = "1234";
  try { assert.equal(await resolveProject("scope-b", signal), "1234"); }
  finally { delete process.env.COZE_PROJECT_ID; }
});

// A brand new Coze account has no coding project, which is the range every
// model listing and reply is authorized against. Creating one can consume the
// account's resources, so the plugin only does it after an explicit opt-in.
test("an account without a project asks to opt in before one is created", async () => {
  delete process.env.COZE_PROJECT_ID;
  delete process.env.COZE_AUTO_CREATE_PROJECT;
  const calls = [];
  const cli = (created) => async (_access, fn) => fn((args) => {
    calls.push(args.join(" "));
    if (!args.includes("create")) return { projects: [] };
    return created ? { project: { id: "7000000000000000077" } } : {};
  });
  await assert.rejects(resolveProject("fresh-account", signal, { cli: cli(true) }), error => {
    assert.equal(error.status, 409);
    assert.match(error.message, /COZE_AUTO_CREATE_PROJECT/);
    assert.ok(!calls.some(call => call.includes("create")));
    return true;
  });

  process.env.COZE_AUTO_CREATE_PROJECT = "1";
  try {
    assert.equal(await resolveProject("opt-in-account", signal, { cli: cli(true) }),
      "7000000000000000077");
    assert.ok(calls.some(call => call.includes("create")));
    await assert.rejects(resolveProject("refused-account", signal, { cli: cli(false) }), {
      status: 502,
      message: /新建编程项目/,
    });
  } finally {
    delete process.env.COZE_AUTO_CREATE_PROJECT;
  }
});

test("catalog refreshes all accessible project models and merges low-cost direct models", async () => {
  const calls = [];
  const models = await directModels("access", signal, {
    projectId: "123",
    fetcher: async (url, init) => {
      calls.push({ url, headers: init.headers, body: init.body });
      if (url.endsWith("/get_vibe_project")) {
        return Response.json({ code: 0, data: { project_info: {
          project_type: 9, space_id: "7000000000000000009", project_id: 123,
        } } });
      }
      if (url.endsWith("/v1/api/project/model_list")) {
        return Response.json({ code: 0, model_list: [
          projectRow("glm-5.3-flash", "GLM-5.3-Flash", {
            capability: ["图片理解", "推理能力"],
          }),
          projectRow("seed-2.1-turbo-paid", "Doubao-Seed-2.1-turbo"),
          projectRow("cn-a", "视觉一号"),
          projectRow("cn-b", "视觉二号"),
          projectRow("locked-model", "Locked", { has_model_access: false }),
          projectRow("offline-model", "Offline", { is_pending_offline: true }),
        ] });
      }
      return Response.json({ code: 0, data: { model_info_list: [
        row("doubao-seed-2-1-turbo-260628", "Doubao-Seed-2.1-turbo"),
        row("doubao-seed-2-0-pro-260215", "Doubao-Seed-2.0-pro"),
        row("cn-dup", "视觉一号"),
        row("offline-model", "Offline", { is_offline: true }),
      ] } });
    },
  });
  assert.deepEqual([...models.keys()], [
    "glm-5.3-flash",
    "seed-2.1-turbo-paid",
    "cn-a",
    "cn-b",
    "doubao-seed-2-0-pro-260215",
  ]);
  assert.equal(models.get("glm-5.3-flash").reasoning, true);
  assert.equal(models.get("glm-5.3-flash").tool_call, true);
  assert.equal(models.get("glm-5.3-flash").capabilities.toolcall, true);
  assert.deepEqual(models.get("glm-5.3-flash").modalities.input, ["text"]);
  assert.equal(models.get("doubao-seed-2-0-pro-260215").temperature, true);
  assert.equal(models.get("doubao-seed-2-0-pro-260215").capabilities.input.pdf, true);
  assert.deepEqual(models.get("doubao-seed-2-0-pro-260215").modalities.input, ["text", "image", "file"]);
  assert.equal(routeOfModel("glm-5.3-flash"), "project");
  assert.equal(routeOfModel("doubao-seed-2-0-pro-260215"), "integration");
  assert.match(calls[0].body, /"project_id":123/);
  assert.match(calls[1].body, /"space_id":"7000000000000000009"/);
  assert.equal(calls[2].headers["X-Coze-Project-Id"], "123");
  assert.equal(calls[2].body, "{}");
});

test("project scope rejects a non-numeric project id", async () => {
  await assert.rejects(resolveProjectScope("a", "not-a-project", signal), {
    status: 400,
    message: /项目 ID 无效/,
  });
});

test("a known non-coding project is never used as the authorization scope", async () => {
  delete process.env.COZE_PROJECT_ID;
  const projects = [
    { id: "7000000000000000011", name: "helper bot", type: "bot" },
    { id: "7000000000000000012", name: "billing", project_type: 0 },
  ];
  const empty = await resolveProject("bot-only-account", signal, {
    listProjects: async () => projects,
  }).catch(error => error);
  assert.equal(empty.status, 409);
  assert.match(empty.message, /COZE_AUTO_CREATE_PROJECT/);

  const untyped = await resolveProject("untyped-account", signal, {
    listProjects: async () => [{ id: "7000000000000000013", name: "no type" }],
  });
  assert.equal(untyped, "7000000000000000013");
});
test("a refresh replaces stale model routes", async () => {
  const makeFetcher = (integrationRows) => async (url) => {
    if (url.endsWith("/get_vibe_project")) {
      return Response.json({ code: 0, data: { project_info: {
        project_type: 9, space_id: "7000000000000000009", project_id: 123,
      } } });
    }
    if (url.endsWith("/v1/api/project/model_list")) {
      return Response.json({ code: 0, model_list: [projectRow("project-model", "Project")] });
    }
    return Response.json({ code: 0, data: { model_info_list: integrationRows } });
  };
  await directModels("route-a", signal, {
    projectId: "123", fetcher: makeFetcher([row("old-integration", "Old")]),
  });
  assert.equal(routeOfModel("old-integration"), "integration");
  await directModels("route-b", signal, { projectId: "123", fetcher: makeFetcher([]) });
  assert.equal(routeOfModel("old-integration"), "project");
});

test("enumeration and chat both carry the project authorization headers", async () => {
  const seen = [];
  await readInferenceModels({ access: "a", projectId: "p", signal, fetcher: async (url, init) => {
    seen.push(init);
    return Response.json({ code: 0, data: { model_info_list: [] } });
  } });
  assert.equal(seen[0].headers["X-Coze-Project-Id"], "p");
  assert.equal(seen[0].headers["Authorization"], "Bearer a");
});

test("non-streaming request aggregates Coze SSE and keeps the full history", async () => {
  const body = { model: "m", stream: false, temperature: 0.3, messages: [
    { role: "system", content: "system" }, { role: "user", content: "old" },
    { role: "assistant", content: "reply" }, { role: "user", content: "new" },
  ] };
  const response = await inference({ access: "a", projectId: "p", body, signal, fetcher: async (_url, init) => {
    const sent = JSON.parse(init.body);
    assert.equal(sent.stream, true);
    assert.equal(sent.temperature, 0.3);
    assert.deepEqual(sent.messages, body.messages);
    const chunks = [
      { choices: [{ delta: { role: "assistant", reasoning_content: "think" }, finish_reason: null }] },
      { choices: [{ delta: { content: "answer" }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ];
    return new Response(chunks.map(item => "data: " + JSON.stringify(item) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  } });
  const data = await response.json();
  assert.equal(data.choices[0].message.content, "answer");
  assert.equal(data.choices[0].message.reasoning_content, "think");
  assert.equal(data.choices[0].finish_reason, "stop");
});

test("streaming requests pass through a readable SSE response", async () => {
  const response = await inference({ access: "a", projectId: "p", signal,
    body: { model: "m", stream: true, messages: [{ role: "user", content: "new" }] },
    fetcher: async () => new Response("data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\n",
      { headers: { "content-type": "text/event-stream" } }),
  });
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const text = await response.text();
  assert.match(text, /"content":"ok"/);
  assert.match(text, /data: \[DONE\]/);
});

test("an SSE error is surfaced instead of becoming an empty successful reply", async () => {
  await assert.rejects(inference({ access: "a", projectId: "p", signal,
    body: { model: "missing", stream: false, messages: [{ role: "user", content: "new" }] },
    fetcher: async () => new Response("data: {\"error\":{\"code\":\"ErrNotFound\",\"message\":\"model not found\"}}\n\n",
      { headers: { "content-type": "text/event-stream" } }),
  }), { status: 400 });
});

test("streaming preserves UTF-8 split across chunks and CRLF boundaries", async () => {
  const payload = Buffer.from(
    'data: {"choices":[{"delta":{"content":"你好"}}]}\r\n\r\n'
    + 'data: [DONE]\r\n\r\n',
  );
  const chineseAt = payload.indexOf(Buffer.from("你"));
  const splitAt = chineseAt + 1;
  const pieces = [payload.subarray(0, splitAt), payload.subarray(splitAt, 70), payload.subarray(70)];
  const body = new ReadableStream({
    start(controller) {
      for (const piece of pieces) controller.enqueue(new Uint8Array(piece));
      controller.close();
    },
  });
  const response = await inference({ access: "a", projectId: "p", signal,
    body: { model: "m", stream: true, messages: [{ role: "user", content: "new" }] },
    fetcher: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
  });
  assert.match(await response.text(), /"content":"你好"/);
});

test("a half-received first block is not parsed as an invalid event", async () => {
  const response = await inference({ access: "a", projectId: "p", signal,
    body: { model: "m", stream: true, messages: [{ role: "user", content: "new" }] },
    fetcher: async () => new Response(
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
      + 'data: {"choices":[{"delta":{"content":"par',
      { headers: { "content-type": "text/event-stream" } },
    ),
  });
  assert.match(await response.text(), /"content":"ok"/);
});

test("non-streaming accepts data:[DONE] without a finish reason", async () => {
  const response = await inference({ access: "a", projectId: "p", signal,
    body: { model: "m", stream: false, messages: [{ role: "user", content: "new" }] },
    fetcher: async () => new Response(
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
      + 'data:[DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } },
    ),
  });
  assert.equal((await response.json()).choices[0].message.content, "ok");
});
