import assert from "node:assert/strict";
import test from "node:test";
import { directReply } from "../src/home.mjs";
import { inference, readInferenceModels } from "../src/inference.mjs";
import {
  candidateProjects, catalogModelId, directModels, resolveProject, resolveProjectScope,
  routeOfModel, upstreamModelId,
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

const nativeCatalog = () => async (url) => {
  if (url.endsWith("/get_vibe_project")) {
    return Response.json({ code: 0, data: { project_info: {
      project_type: 9, space_id: "7000000000000000009", project_id: 123,
    } } });
  }
  if (url.endsWith("/v1/api/project/model_list")) {
    return Response.json({ code: 0, model_list: [
      projectRow("seed-2.1-turbo-paid", "Doubao-Seed-2.1-turbo"),
      projectRow("doubao-seed-2-0-pro-260215", "Doubao-Seed-2.0-pro"),
    ] });
  }
  return Response.json({ code: 0, data: { model_info_list: [
    row("doubao-seed-2-1-turbo-260628", "Doubao-Seed-2.1-turbo"),
    row("doubao-seed-2-0-pro-260215", "Doubao-Seed-2.0-pro"),
  ] } });
};

test("native integration models upgrade the route and keep their project alias", async () => {
  const models = await directModels("alias-access", signal, {
    projectId: "123", fetcher: nativeCatalog(),
  });
  assert.deepEqual([...models.keys()], ["seed-2.1-turbo-paid", "doubao-seed-2-0-pro-260215"]);
  assert.equal(routeOfModel("seed-2.1-turbo-paid"), "integration");
  assert.equal(routeOfModel("doubao-seed-2-1-turbo-260628"), "integration");
  assert.equal(routeOfModel("doubao-seed-2-0-pro-260215"), "integration");
  assert.equal(catalogModelId("doubao-seed-2-1-turbo-260628"), "seed-2.1-turbo-paid");
  assert.equal(catalogModelId("seed-2.1-turbo-paid"), "seed-2.1-turbo-paid");
  assert.equal(upstreamModelId("seed-2.1-turbo-paid"), "doubao-seed-2-1-turbo-260628");
  assert.equal(upstreamModelId("doubao-seed-2-0-pro-260215"), "doubao-seed-2-0-pro-260215");
  assert.equal(models.get("seed-2.1-turbo-paid").name, "Doubao-Seed-2.1-turbo");
  assert.match(models.get("seed-2.1-turbo-paid").description, /原生工具调用通道/);
});

const mixedCatalog = () => async (url) => {
  if (url.endsWith("/get_vibe_project")) {
    return Response.json({ code: 0, data: { project_info: {
      project_type: 9, space_id: "7000000000000000009", project_id: 123,
    } } });
  }
  if (url.endsWith("/v1/api/project/model_list")) {
    return Response.json({ code: 0, model_list: [
      projectRow("glm-5.3-flash", "GLM-5.3-Flash"),
      projectRow("seed-2.1-turbo-paid", "Doubao-Seed-2.1-turbo"),
    ] });
  }
  return Response.json({ code: 0, data: { model_info_list: [
    row("doubao-seed-2-1-turbo-260628", "Doubao-Seed-2.1-turbo"),
  ] } });
};

test("COZE_NATIVE_ONLY keeps only the native tool-call models", async () => {
  delete process.env.COZE_NATIVE_ONLY;
  const all = await directModels("native-only-off", signal, {
    projectId: "123", fetcher: mixedCatalog(),
  });
  assert.deepEqual([...all.keys()], ["glm-5.3-flash", "seed-2.1-turbo-paid"]);
  assert.equal(routeOfModel("glm-5.3-flash"), "project");
  assert.equal(routeOfModel("seed-2.1-turbo-paid"), "integration");
  assert.match(all.get("glm-5.3-flash").description,
    /云端桥接通道（支持工具调用，部分模型多工具可能受云端限制）/);
  assert.match(all.get("seed-2.1-turbo-paid").description, /原生工具调用通道/);

  process.env.COZE_NATIVE_ONLY = "1";
  try {
    const native = await directModels("native-only-on", signal, {
      projectId: "123", fetcher: mixedCatalog(),
    });
    assert.deepEqual([...native.keys()], ["seed-2.1-turbo-paid"]);
    assert.equal(routeOfModel("seed-2.1-turbo-paid"), "integration");
    assert.equal(native.has("glm-5.3-flash"), false);
  } finally {
    delete process.env.COZE_NATIVE_ONLY;
  }
});

test("direct replies call the aliased upstream model but echo the client model", async () => {
  await directModels("reply-access", signal, { projectId: "123", fetcher: nativeCatalog() });
  const sent = [];
  const invoke = ({ access, projectId, body, signal: innerSignal }) => inference({
    access, projectId, body, signal: innerSignal,
    fetcher: async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'
        + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const response = await directReply({
    access: "reply-access",
    body: {
      model: "seed-2.1-turbo-paid",
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    },
    signal,
    project: async () => "123",
    invoke,
  });
  const data = await response.json();
  assert.equal(sent[0].model, "doubao-seed-2-1-turbo-260628");
  assert.equal(sent[0].responseModel, undefined);
  assert.equal(data.model, "seed-2.1-turbo-paid");
  assert.equal(data.choices[0].message.content, "ok");
});

test("a missing project is invalidated and the next candidate is used", async () => {
  delete process.env.COZE_PROJECT_ID;
  const list = [
    { id: "700000000000101", name: "gone", type: "web" },
    { id: "700000000000102", name: "good", type: "web" },
  ];
  const scopes = [];
  const fetcher = async (url, init) => {
    if (url.endsWith("/get_vibe_project")) {
      const body = JSON.parse(init.body);
      scopes.push(body.project_id);
      if (body.project_id === 700000000000101) {
        return Response.json({ code: 404, msg: "项目不存在" }, { status: 404 });
      }
      return Response.json({ code: 0, data: { project_info: {
        project_type: 9, space_id: "7000000000000000009", project_id: body.project_id,
      } } });
    }
    if (url.endsWith("/v1/api/project/model_list")) {
      return Response.json({ code: 0, model_list: [projectRow("m1", "Model 1")] });
    }
    return Response.json({ code: 0, data: { model_info_list: [] } });
  };
  const models = await directModels("missing-access", signal, {
    listProjects: async () => list, fetcher,
  });
  assert.deepEqual([...models.keys()], ["m1"]);
  assert.deepEqual(scopes, [700000000000101, 700000000000102]);
  assert.equal(await resolveProject("missing-access", signal, {
    listProjects: async () => list,
  }), "700000000000102");
});

test("a project-not-found scope error clears the cached project", async () => {
  delete process.env.COZE_PROJECT_ID;
  let listCalls = 0;
  const listProjects = async () => {
    listCalls += 1;
    return [{ id: "7000000000000000201", name: "gone", type: "web" }];
  };
  assert.equal(await resolveProject("scope-invalidate", signal, { listProjects }),
    "7000000000000000201");
  assert.equal(listCalls, 1);
  await assert.rejects(resolveProjectScope("scope-invalidate", "7000000000000000201", signal, {
    fetcher: async () => Response.json({ code: 404, msg: "项目不存在" }, { status: 404 }),
  }), { status: 404 });
  assert.equal(await resolveProject("scope-invalidate", signal, { listProjects }),
    "7000000000000000201");
  assert.equal(listCalls, 2);
});

const integrationShards = [
  { choices: [{ delta: { role: "assistant", tool_calls: [{
    index: 0, id: "call_1", type: "function",
    function: { name: "get_weather", arguments: "" },
  }] }, finish_reason: null }] },
  { choices: [{ delta: { tool_calls: [{
    index: 0, id: "", type: "", function: { name: "", arguments: '{"city":' },
  }] }, finish_reason: null }] },
  { choices: [{ delta: { tool_calls: [{
    index: 0, id: "", type: "", function: { name: "", arguments: '"北京"}' },
  }] }, finish_reason: "tool_calls" }] },
];

test("native integration tool-call shards merge in a non-streaming reply", async () => {
  const response = await inference({ access: "a", projectId: "p", signal,
    body: { model: "m", stream: false, messages: [{ role: "user", content: "天气" }] },
    fetcher: async () => new Response(
      integrationShards.map(item => "data: " + JSON.stringify(item) + "\n\n").join("")
      + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    ),
  });
  const data = await response.json();
  const call = data.choices[0].message.tool_calls[0];
  assert.equal(call.id, "call_1");
  assert.equal(call.type, "function");
  assert.equal(call.function.name, "get_weather");
  assert.deepEqual(JSON.parse(call.function.arguments), { city: "北京" });
  assert.equal(data.choices[0].finish_reason, "tool_calls");
});

test("native integration tool-call shards pass through a stream unchanged", async () => {
  const response = await inference({ access: "a", projectId: "p", signal,
    body: { model: "m", stream: true, messages: [{ role: "user", content: "天气" }] },
    fetcher: async () => new Response(
      integrationShards.map(item => "data: " + JSON.stringify(item) + "\n\n").join("")
      + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    ),
  });
  const text = await response.text();
  assert.match(text, /"id":"call_1"/);
  assert.match(text, /"name":"get_weather"/);
  assert.match(text, /"type":""/);
  assert.match(text, /data: \[DONE\]/);
});

test("COZE_ORG_ID and COZE_SPACE_ID are forwarded to list and create", async () => {
  const previous = {
    org: process.env.COZE_ORG_ID,
    space: process.env.COZE_SPACE_ID,
    auto: process.env.COZE_AUTO_CREATE_PROJECT,
  };
  const calls = [];
  const cli = async (_access, fn) => fn((args) => {
    calls.push(args.join(" "));
    if (args.includes("create")) return { project: { id: "7000000000000000077" } };
    if (args.includes("list") && args.includes("project")) {
      return { projects: [{ id: "7000000000000000002", type: "web" }] };
    }
    return {};
  });
  try {
    delete process.env.COZE_AUTO_CREATE_PROJECT;
    process.env.COZE_ORG_ID = "7000000000000000301";
    process.env.COZE_SPACE_ID = "7000000000000000302";
    assert.deepEqual(
      await candidateProjects("org-space-list", signal, { cli }),
      ["7000000000000000002"],
    );
    assert.equal(calls[0],
      "code project list --org-id 7000000000000000301 --space-id 7000000000000000302"
      + " --size 20 --order-by 0 --order-type 0");

    process.env.COZE_AUTO_CREATE_PROJECT = "1";
    assert.equal(
      await resolveProject("org-space-create", signal, {
        listProjects: async () => [],
        cli,
      }),
      "7000000000000000077",
    );
    assert.ok(calls.some(call => call.startsWith("code project create")
      && call.includes("--org-id 7000000000000000301")
      && call.includes("--space-id 7000000000000000302")));
  } finally {
    if (previous.org === undefined) delete process.env.COZE_ORG_ID;
    else process.env.COZE_ORG_ID = previous.org;
    if (previous.space === undefined) delete process.env.COZE_SPACE_ID;
    else process.env.COZE_SPACE_ID = previous.space;
    if (previous.auto === undefined) delete process.env.COZE_AUTO_CREATE_PROJECT;
    else process.env.COZE_AUTO_CREATE_PROJECT = previous.auto;
  }
});

test("an invalid COZE_ORG_ID or COZE_SPACE_ID is refused", async () => {
  const previous = {
    org: process.env.COZE_ORG_ID,
    space: process.env.COZE_SPACE_ID,
  };
  const cli = async () => ({ projects: [] });
  try {
    process.env.COZE_ORG_ID = "not-a-number";
    await assert.rejects(candidateProjects("bad-org", signal, { cli }), {
      status: 400,
      message: /COZE_ORG_ID/,
    });
    delete process.env.COZE_ORG_ID;
    process.env.COZE_SPACE_ID = "not-a-number";
    await assert.rejects(candidateProjects("bad-space", signal, { cli }), {
      status: 400,
      message: /COZE_SPACE_ID/,
    });
  } finally {
    if (previous.org === undefined) delete process.env.COZE_ORG_ID;
    else process.env.COZE_ORG_ID = previous.org;
    if (previous.space === undefined) delete process.env.COZE_SPACE_ID;
    else process.env.COZE_SPACE_ID = previous.space;
  }
});

test("switching organization or space does not reuse the old project cache", async () => {
  const previous = {
    org: process.env.COZE_ORG_ID,
    space: process.env.COZE_SPACE_ID,
  };
  try {
    delete process.env.COZE_ORG_ID;
    process.env.COZE_SPACE_ID = "7000000000000000601";
    assert.equal(await resolveProject("scope-cache", signal, {
      listProjects: async () => [{ id: "7000000000000000602", type: "web" }],
    }), "7000000000000000602");
    process.env.COZE_SPACE_ID = "7000000000000000603";
    assert.equal(await resolveProject("scope-cache", signal, {
      listProjects: async () => [{ id: "7000000000000000604", type: "web" }],
    }), "7000000000000000604");
  } finally {
    if (previous.org === undefined) delete process.env.COZE_ORG_ID;
    else process.env.COZE_ORG_ID = previous.org;
    if (previous.space === undefined) delete process.env.COZE_SPACE_ID;
    else process.env.COZE_SPACE_ID = previous.space;
  }
});

test("an empty personal space scans enterprise organizations and spaces", async () => {
  const previous = {
    org: process.env.COZE_ORG_ID,
    space: process.env.COZE_SPACE_ID,
  };
  const calls = [];
  const cli = async (_access, fn) => fn((args) => {
    const text = args.join(" ");
    calls.push(text);
    if (text === "organization list") {
      return { organizations: [{ id: "7000000000000000401" }] };
    }
    if (text === "space list") return { spaces: [] };
    if (text === "space list --org-id 7000000000000000401") {
      return { spaces: [{ id: "7000000000000000402" }] };
    }
    if (text.startsWith("code project list")
        && text.includes("--space-id 7000000000000000402")) {
      return { projects: [{ id: "7000000000000000403", type: "web" }] };
    }
    if (text.startsWith("code project list")) return { projects: [] };
    return {};
  });
  try {
    delete process.env.COZE_ORG_ID;
    delete process.env.COZE_SPACE_ID;
    assert.deepEqual(await candidateProjects("org-scan", signal, { cli }),
      ["7000000000000000403"]);
    assert.ok(calls.includes("organization list"));
    assert.ok(calls.includes("space list --org-id 7000000000000000401"));
    assert.ok(calls.some(call => call.includes("--org-id 7000000000000000401")
      && call.includes("--space-id 7000000000000000402")));
  } finally {
    if (previous.org === undefined) delete process.env.COZE_ORG_ID;
    else process.env.COZE_ORG_ID = previous.org;
    if (previous.space === undefined) delete process.env.COZE_SPACE_ID;
    else process.env.COZE_SPACE_ID = previous.space;
  }
});

test("an explicit COZE_PROJECT_ID that upstream cannot see gets a clear 404", async () => {
  const previous = process.env.COZE_PROJECT_ID;
  const fetcher = async (url) => url.endsWith("/get_vibe_project")
    ? Response.json({ code: 230000006, msg: "项目不存在" })
    : Response.json({ code: 0 });
  try {
    process.env.COZE_PROJECT_ID = "7000000000000000501";
    await assert.rejects(directModels("explicit-missing", signal, { fetcher }), error => {
      assert.equal(error.status, 404);
      assert.match(error.message, /coze code project list/);
      assert.match(error.message, /COZE_AUTO_CREATE_PROJECT/);
      assert.match(error.message, /7000000000000000501/);
      return true;
    });
    delete process.env.COZE_PROJECT_ID;
    await assert.rejects(directModels("explicit-option-missing", signal, {
      projectId: "7000000000000000502", fetcher,
    }), { status: 404 });
  } finally {
    if (previous === undefined) delete process.env.COZE_PROJECT_ID;
    else process.env.COZE_PROJECT_ID = previous;
  }
});

test("COZE_NATIVE_ONLY rejects a project model at the reply entry", async () => {
  await directModels("native-only-entry", signal, {
    projectId: "123", fetcher: mixedCatalog(),
  });
  const previous = process.env.COZE_NATIVE_ONLY;
  process.env.COZE_NATIVE_ONLY = "1";
  try {
    let extendedCalls = 0;
    let invokeCalls = 0;
    const base = {
      access: "native-only-entry",
      signal,
      project: async () => "123",
      invoke: async () => { invokeCalls += 1; return Response.json({}); },
      extended: async () => { extendedCalls += 1; return Response.json({}); },
    };
    await assert.rejects(directReply({
      ...base,
      body: {
        model: "glm-5.3-flash", stream: false,
        messages: [{ role: "user", content: "hi" }],
      },
    }), error => {
      assert.equal(error.status, 400);
      assert.match(error.message, /COZE_NATIVE_ONLY/);
      assert.match(error.message, /云端桥接通道/);
      return true;
    });
    assert.equal(extendedCalls, 0);
    await directReply({
      ...base,
      body: {
        model: "seed-2.1-turbo-paid", stream: false,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    assert.equal(invokeCalls, 1);
    assert.equal(extendedCalls, 0);
  } finally {
    if (previous === undefined) delete process.env.COZE_NATIVE_ONLY;
    else process.env.COZE_NATIVE_ONLY = previous;
  }
});

test("upstream IDs of merged native aliases resolve to integration and work under COZE_NATIVE_ONLY", async () => {
  const catalogFetcher = async (url) => {
    if (url.endsWith("/get_vibe_project")) {
      return Response.json({ code: 0, data: { project_info: {
        project_type: 9, space_id: "7000000000000000009", project_id: 123,
      } } });
    }
    if (url.endsWith("/v1/api/project/model_list")) {
      return Response.json({ code: 0, model_list: [
        projectRow("seed-2.1-turbo-paid", "Doubao-Seed-2.1-turbo"),
        projectRow("cn-a", "视觉一号"),
      ] });
    }
    return Response.json({ code: 0, data: { model_info_list: [
      row("doubao-seed-2-1-turbo-260628", "Doubao-Seed-2.1-turbo"),
      row("cn-dup", "视觉一号"),
    ] } });
  };
  await directModels("upstream-alias-access", signal, { projectId: "123", fetcher: catalogFetcher });
  assert.equal(catalogModelId("doubao-seed-2-1-turbo-260628"), "seed-2.1-turbo-paid");
  assert.equal(catalogModelId("cn-dup"), "cn-a");
  assert.equal(routeOfModel("cn-dup"), "integration");
  assert.equal(upstreamModelId("cn-dup"), "cn-dup");

  const previous = process.env.COZE_NATIVE_ONLY;
  process.env.COZE_NATIVE_ONLY = "1";
  try {
    const sent = [];
    const invoke = ({ access, projectId, body, signal: innerSignal }) => inference({
      access, projectId, body, signal: innerSignal,
      fetcher: async (_url, init) => {
        sent.push(JSON.parse(init.body));
        return new Response(
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'
          + "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    for (const upstreamId of ["doubao-seed-2-1-turbo-260628", "cn-dup"]) {
      const response = await directReply({
        access: "upstream-alias-access",
        body: { model: upstreamId, stream: false, messages: [{ role: "user", content: "hi" }] },
        signal,
        project: async () => "123",
        invoke,
      });
      const data = await response.json();
      assert.equal(data.model, upstreamId);
    }
    assert.deepEqual(sent.map(item => item.model), ["doubao-seed-2-1-turbo-260628", "cn-dup"]);
  } finally {
    if (previous === undefined) delete process.env.COZE_NATIVE_ONLY;
    else process.env.COZE_NATIVE_ONLY = previous;
  }

  // A subsequent refresh that drops the alias clears its reverse lookup too.
  await directModels("upstream-alias-cleared", signal, {
    projectId: "123",
    fetcher: async (url) => {
      if (url.endsWith("/get_vibe_project")) {
        return Response.json({ code: 0, data: { project_info: {
          project_type: 9, space_id: "7000000000000000009", project_id: 123,
        } } });
      }
      if (url.endsWith("/v1/api/project/model_list")) {
        return Response.json({ code: 0, model_list: [projectRow("cn-a", "视觉一号")] });
      }
      return Response.json({ code: 0, data: { model_info_list: [] } });
    },
  });
  assert.equal(catalogModelId("cn-dup"), "cn-dup");
  assert.equal(routeOfModel("cn-dup"), "project");
});
