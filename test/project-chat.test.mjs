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
