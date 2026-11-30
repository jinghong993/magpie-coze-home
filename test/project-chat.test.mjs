import assert from "node:assert/strict";
import test from "node:test";
import { projectPrompt, projectReply } from "../src/project-chat.mjs";

const messages = [
  { role: "system", content: "Keep the answer short." },
  { role: "user", content: "Previous question" },
  { role: "assistant", content: "Previous answer" },
  { role: "user", content: "请只回复：已连通" },
];

function upstream(events) {
  return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } });
}

const answerEvents = [
  { type: "message_start", content: { message_start: {} } },
  { type: "thinking", content: { thinking: "先" } },
  { type: "thinking", content: { thinking: "检查" } },
  { type: "answer", content: { answer: "已" } },
  { type: "answer", content: { answer: "连通" } },
  {
    type: "message_end",
    content: { message_end: { code: "0", token_cost: {
      input_tokens: 20, output_tokens: 3, total_tokens: 23,
    } } },
  },
];

function fakeCoze({ streamed = answerEvents, failSend = false } = {}) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/conversation/create")) {
      return Response.json({ code: 0, Data: { id: "conversation-1" } });
    }
    if (url.includes("/update_setting")) return Response.json({ code: 0 });
    if (url.includes("/chat/history")) return Response.json({ code: 0, session_id: "session-1" });
    if (url.includes("/get_frontier_key")) {
      return Response.json({ code: 0, data: { device_id: "7000000000000000042" } });
    }
    if (url.endsWith("/chat/message/send")) {
      if (failSend) {
        return upstream([{
          type: "error",
          content: { error: { code: "120000999", error_msg: "测试错误" } },
        }]);
      }
      return upstream(streamed);
    }
    if (url.endsWith("/conversation-1/delete")) return Response.json({ code: 0 });
    throw new Error("unexpected request " + url);
  };
  return { calls, fetcher };
}

test("project prompt keeps every OpenAI role and the full history", () => {
  const prompt = projectPrompt(messages);
  assert.match(prompt, /\[SYSTEM\]\nKeep the answer short\./);
  assert.match(prompt, /\[USER\]\nPrevious question/);
  assert.match(prompt, /\[ASSISTANT\]\nPrevious answer/);
  assert.match(prompt, /\[USER\]\n请只回复：已连通/);
});

test("project chat replies without creating a homepage conversation", async () => {
  const fake = fakeCoze();
  const response = await projectReply({
    access: "access",
    projectId: "7000000000000000002",
    model: "glm-5.3-flash",
    messages,
    stream: false,
    signal: new AbortController().signal,
    fetcher: fake.fetcher,
  });
  const reply = await response.json();
  assert.equal(reply.model, "glm-5.3-flash");
  assert.equal(reply.choices[0].message.content, "已连通");
  assert.equal(reply.choices[0].message.reasoning_content, "先检查");
  assert.equal(reply.usage.prompt_tokens, 20);

  const send = fake.calls.find(call => call.url.endsWith("/chat/message/send"));
  assert.match(send.init.body, /"device_id":7000000000000000042/);
  assert.doesNotMatch(send.init.body, /"device_id":\s*"/);
  assert.match(send.init.body, /Previous question/);
  const update = fake.calls.find(call => call.url.endsWith("/update_setting"));
  assert.equal(JSON.parse(update.init.body).model_setting.model_name, "glm-5.3-flash");
  assert.ok(fake.calls.some(call => call.url.endsWith("/conversation-1/delete")));
  assert.ok(fake.calls.every(call => !call.url.includes("/api/coze_claw/message/chat")));
  assert.ok(fake.calls.every(call => !call.url.includes("/session/get_main")));
});

test("project chat translates streaming events and cleans up after the stream", async () => {
  const fake = fakeCoze();
  const response = await projectReply({
    access: "stream-access",
    projectId: "7000000000000000002",
    model: "glm-5.3-flash",
    messages,
    stream: true,
    signal: new AbortController().signal,
    fetcher: fake.fetcher,
  });
  const body = await response.text();
  assert.match(body, /"reasoning_content":"先"/);
  assert.match(body, /"content":"已"/);
  assert.match(body, /"finish_reason":"stop"/);
  assert.match(body, /data: \[DONE\]/);
  assert.ok(fake.calls.some(call => call.url.endsWith("/conversation-1/delete")));
});

test("a failed project reply still deletes its temporary conversation", async () => {
  const fake = fakeCoze({
    streamed: [{ type: "error", content: { error: { code: "120000999", error_msg: "测试错误" } } }],
  });
  await assert.rejects(projectReply({
    access: "failure-access",
    projectId: "7000000000000000002",
    model: "glm-5.3-flash",
    messages,
    signal: new AbortController().signal,
    fetcher: fake.fetcher,
  }), { status: 502 });
  assert.ok(fake.calls.some(call => call.url.endsWith("/conversation-1/delete")));
});

// A depleted balance reaches Coze as an error event on an HTTP 200 stream, and
// clients that only read answer deltas would show it as an empty reply.
const billingEvents = [
  { type: "message_start", content: { message_start: {} } },
  { type: "error", content: { error: {
    code: "120000026", error_msg: "用户权益不足,请充值",
  } } },
];

for (const stream of [false, true]) {
  test(`a project quota failure reports ${stream ? "before the stream starts" : "as an HTTP error"}`, async () => {
    const fake = fakeCoze({ streamed: billingEvents });
    await assert.rejects(projectReply({
      access: `quota-access-${stream}`,
      projectId: "7000000000000000002",
      model: "glm-5.3-flash",
      messages,
      stream,
      signal: new AbortController().signal,
      fetcher: fake.fetcher,
    }), error => {
      assert.equal(error.status, 429);
      assert.match(error.message, /模型额度不足/);
      assert.match(error.message, /用户权益不足/);
      return true;
    });
    assert.ok(fake.calls.some(call => call.url.endsWith("/conversation-1/delete")));
  });
}

// Coze rejects an expired credential with code 700012006 on an HTTP 200 body.
test("a project login failure asks the user to sign in again", async () => {
  const fake = fakeCoze();
  const rejectExpired = async (url, init) => url.endsWith("/conversation/create")
    ? Response.json({ code: 700012006, msg: "login required" })
    : fake.fetcher(url, init);
  await assert.rejects(projectReply({
    access: "expired-access",
    projectId: "7000000000000000002",
    model: "glm-5.3-flash",
    messages,
    stream: true,
    signal: new AbortController().signal,
    fetcher: rejectExpired,
  }), error => {
    assert.equal(error.status, 401);
    assert.equal(error.signIn, "expired");
    return true;
  });
});

test("an accepted project stream keeps its partial answer and error reason", async () => {
  const fake = fakeCoze({
    streamed: [...answerEvents.slice(0, 4),
      { type: "error", content: { error: { code: "120000026", error_msg: "额度用完" } } }],
  });
  const response = await projectReply({
    access: "partial-access",
    projectId: "7000000000000000002",
    model: "glm-5.3-flash",
    messages,
    stream: true,
    signal: new AbortController().signal,
    fetcher: fake.fetcher,
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /"content":"已"/);
  assert.match(body, /"code":429/);
  assert.match(body, /额度用完/);
  assert.ok(fake.calls.some(call => call.url.endsWith("/conversation-1/delete")));
});

test("a failed send request still deletes the temporary conversation", async () => {
  const fake = fakeCoze();
  const failed = async (url, init) => url.endsWith("/chat/message/send")
    ? new Response(null, { status: 500 })
    : fake.fetcher(url, init);
  await assert.rejects(projectReply({
    access: "send-failure", projectId: "7000000000000000002",
    model: "glm-5.3-flash", messages, stream: true,
    signal: new AbortController().signal, fetcher: failed,
  }), { status: 500 });
  assert.ok(fake.calls.some(call => call.url.endsWith("/conversation-1/delete")));
});

test("a non-SSE JSON send response is rejected and cleaned up", async () => {
  const fake = fakeCoze();
  const wrongType = async (url, init) => url.endsWith("/chat/message/send")
    ? Response.json({ code: 0, data: { message: "not a stream" } })
    : fake.fetcher(url, init);
  await assert.rejects(projectReply({
    access: "wrong-type", projectId: "7000000000000000002",
    model: "glm-5.3-flash", messages, stream: false,
    signal: new AbortController().signal, fetcher: wrongType,
  }), { status: 502, message: /没有返回流式回复/ });
  assert.ok(fake.calls.some(call => call.url.endsWith("/conversation-1/delete")));
});

test("a stream with no answer text reports an empty reply and cleans up", async () => {
  const fake = fakeCoze({
    streamed: [
      { type: "message_start", content: { message_start: {} } },
      { type: "message_end", content: { message_end: { code: "0" } } },
    ],
  });
  await assert.rejects(projectReply({
    access: "empty-stream", projectId: "7000000000000000002",
    model: "glm-5.3-flash", messages, stream: true,
    signal: new AbortController().signal, fetcher: fake.fetcher,
  }), { status: 502, message: /未返回文本/ });
  assert.ok(fake.calls.some(call => call.url.endsWith("/conversation-1/delete")));
});

test("aborting a stream reports cancellation and cleans up", async () => {
  const fake = fakeCoze();
  const controller = new AbortController();
  const encoder = new TextEncoder();
  let sendStream;
  const stalled = async (url, init) => {
    if (!url.endsWith("/chat/message/send")) return fake.fetcher(url, init);
    return new Response(new ReadableStream({
      start(streamController) {
        sendStream = streamController;
        streamController.enqueue(encoder.encode('data: {"type":"message_start","content":{"message_start":{}}}\n\n'));
        streamController.enqueue(encoder.encode('data: {"type":"thinking","content":{"thinking":"先"}}\n\n'));
      },
    }), { headers: { "content-type": "text/event-stream" } });
  };
  const response = await projectReply({
    access: "abort-stream", projectId: "7000000000000000002",
    model: "glm-5.3-flash", messages, stream: true,
    signal: controller.signal, fetcher: stalled,
  });
  const bodyPromise = response.text();
  controller.abort();
  const body = await bodyPromise;
  assert.match(body, /"code":499/);
  assert.match(body, /已取消/);
  assert.ok(fake.calls.some(call => call.url.endsWith("/conversation-1/delete")));
  sendStream?.close();
});
