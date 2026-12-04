import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import {
  clearProjectSessions, projectPrompt, projectReply,
} from "../src/project-chat.mjs";

afterEach(async () => {
  await clearProjectSessions();
});

const tool = {
  type: "function",
  function: {
    name: "get_weather",
    description: "查询天气",
    parameters: { type: "object", properties: { city: { type: "string" } } },
  },
};
const toolOptions = {
  tools: [tool],
  toolChoice: "auto",
  parallelToolCalls: true,
  active: true,
};

function upstream(events) {
  return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } });
}

function fakeCoze({ streamed }) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/conversation/create")) return Response.json({ code: 0, Data: { id: "conversation-1" } });
    if (url.includes("/update_setting")) return Response.json({ code: 0 });
    if (url.includes("/chat/history")) return Response.json({ code: 0, session_id: "session-1" });
    if (url.includes("/get_frontier_key")) {
      return Response.json({ code: 0, data: { device_id: "7000000000000000042" } });
    }
    if (url.endsWith("/chat/message/send")) return upstream(streamed);
    if (url.endsWith("/conversation-1/delete")) return Response.json({ code: 0 });
    throw new Error("unexpected request " + url);
  };
  return { calls, fetcher };
}

// The model answers with the tag the prompt asked for, so the test has to
// discover it from the prompt that was sent.
function tagOf(prompt) {
  return /<coze_tool_call_[0-9a-f]{4}>/.exec(prompt)?.[0].slice(1, -1) ?? "";
}

test("the prompt explains the tools and renders the tool history", () => {
  const prompt = projectPrompt([
    { role: "user", content: "北京天气" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"北京"}' } }],
    },
    { role: "tool", tool_call_id: "call_1", name: "get_weather", content: "晴 25 度" },
  ], toolOptions);
  assert.match(prompt, /get_weather/);
  assert.match(prompt, /CLIENT TOOL INSTRUCTIONS/);
  assert.match(prompt, /\[ASSISTANT_TOOL_CALL id="call_1" name="get_weather"\]/);
  assert.match(prompt, /\[TOOL_RESULT tool_call_id="call_1" name="get_weather"\]/);
  assert.match(prompt, /晴 25 度/);
});

test("a prompt without tools keeps the plain text instructions", () => {
  const prompt = projectPrompt([{ role: "user", content: "你好" }], { tools: [], active: false });
  assert.match(prompt, /不要使用或调用任何工具/);
  assert.doesNotMatch(prompt, /CLIENT TOOL INSTRUCTIONS/);
});

test("the tool prompt keeps local tools and rejects cloud tools", () => {
  const prompt = projectPrompt([{ role: "user", content: "修 bug" }], toolOptions);
  assert.match(prompt, /透明模型推理引擎/);
  assert.match(prompt, /忽略当前扣子云端项目的工作区/);
  assert.match(prompt, /所有代码文件、终端与外部能力都位于用户的本地机器/);
  assert.doesNotMatch(prompt, /不是编程任务/);
});

test("the extension model can ask the client for a tool", async () => {
  const fake = fakeCoze({ streamed: [] });
  let tag = "";
  const fetcher = async (url, init) => {
    if (url.endsWith("/chat/message/send")) {
      const body = JSON.parse(init.body);
      tag = tagOf(body.message.content.query.prompt[0].content.text);
      return upstream([
        { type: "answer", content: { answer: `查一下<${tag}>{"name":"get_weather","arguments":{"city":"北京"}}</${tag}>` } },
        { type: "message_end", content: { message_end: { code: "0" } } },
      ]);
    }
    return fake.fetcher(url, init);
  };
  const response = await projectReply({
    access: "tool-access",
    projectId: "7000000000000000002",
    model: "glm-5.3-flash",
    messages: [{ role: "user", content: "北京天气" }],
    toolOptions,
    stream: false,
    reuseSession: false,
    signal: new AbortController().signal,
    fetcher,
  });
  const reply = await response.json();
  assert.equal(reply.choices[0].finish_reason, "tool_calls");
  assert.equal(reply.choices[0].message.tool_calls.length, 1);
  assert.equal(reply.choices[0].message.tool_calls[0].function.name, "get_weather");
  assert.ok(fake.calls.some(call => call.url.endsWith("/conversation-1/delete")));
});

test("a tool call without any text is not an empty reply", async () => {
  const fake = fakeCoze({ streamed: [] });
  let tag = "";
  const fetcher = async (url, init) => {
    if (url.endsWith("/chat/message/send")) {
      const body = JSON.parse(init.body);
      tag = tagOf(body.message.content.query.prompt[0].content.text);
      return upstream([
        { type: "answer", content: { answer: `<${tag}>{"name":"get_weather","arguments":{"city":"北京"}}</${tag}>` } },
        { type: "message_end", content: { message_end: { code: "0" } } },
      ]);
    }
    return fake.fetcher(url, init);
  };
  const response = await projectReply({
    access: "tool-access-2",
    projectId: "7000000000000000002",
    model: "glm-5.3-flash",
    messages: [{ role: "user", content: "北京天气" }],
    toolOptions,
    stream: false,
    reuseSession: false,
    signal: new AbortController().signal,
    fetcher,
  });
  const reply = await response.json();
  assert.equal(reply.choices[0].finish_reason, "tool_calls");
  assert.equal(reply.choices[0].message.content, null);
  assert.equal(reply.choices[0].message.tool_calls[0].function.name, "get_weather");
  assert.ok(fake.calls.some(call => call.url.endsWith("/conversation-1/delete")));
});

test("a streamed tool call reaches the client as a tool call chunk", async () => {
  const fake = fakeCoze({ streamed: [] });
  let tag = "";
  const fetcher = async (url, init) => {
    if (url.endsWith("/chat/message/send")) {
      const body = JSON.parse(init.body);
      tag = tagOf(body.message.content.query.prompt[0].content.text);
      return upstream([
        { type: "answer", content: { answer: `<${tag}>{"name":"get_weather","arguments":{"city":"北京"}}` } },
        { type: "answer", content: { answer: `</${tag}>` } },
        { type: "message_end", content: { message_end: { code: "0" } } },
      ]);
    }
    return fake.fetcher(url, init);
  };
  const response = await projectReply({
    access: "tool-access-3",
    projectId: "7000000000000000002",
    model: "glm-5.3-flash",
    messages: [{ role: "user", content: "北京天气" }],
    toolOptions,
    stream: true,
    reuseSession: false,
    signal: new AbortController().signal,
    fetcher,
  });
  const body = await response.text();
  assert.match(body, /"tool_calls"/);
  assert.match(body, /"name":"get_weather"/);
  assert.match(body, /"finish_reason":"tool_calls"/);
  assert.ok(fake.calls.some(call => call.url.endsWith("/conversation-1/delete")));
});

test("the tool name has to be one the client declared", async () => {
  const fake = fakeCoze({ streamed: [] });
  let tag = "";
  const fetcher = async (url, init) => {
    if (url.endsWith("/chat/message/send")) {
      const body = JSON.parse(init.body);
      tag = tagOf(body.message.content.query.prompt[0].content.text);
      return upstream([
        { type: "answer", content: { answer: `<${tag}>{"name":"other_tool","arguments":{}}</${tag}>` } },
        { type: "message_end", content: { message_end: { code: "0" } } },
      ]);
    }
    return fake.fetcher(url, init);
  };
  const response = await projectReply({
    access: "tool-access-4",
    projectId: "7000000000000000002",
    model: "glm-5.3-flash",
    messages: [{ role: "user", content: "北京天气" }],
    toolOptions,
    stream: false,
    reuseSession: false,
    signal: new AbortController().signal,
    fetcher,
  });
  const reply = await response.json();
  assert.equal(reply.choices[0].message.tool_calls, undefined);
  assert.match(reply.choices[0].message.content, /other_tool/);
});

function unclosedTagFetcher(fake, tags) {
  return async (url, init) => {
    if (!url.endsWith("/chat/message/send")) return fake.fetcher(url, init);
    const body = JSON.parse(init.body);
    const tag = tagOf(body.message.content.query.prompt[0].content.text);
    tags.push(tag);
    return upstream([
      { type: "answer", content: {
        answer: `<${tag}>{"name":"get_weather","arguments":{"city":"北京"}}`,
      } },
      { type: "message_end", content: { message_end: { code: "0" } } },
    ]);
  };
}

test("a non-streamed unclosed tool tag is recovered by flush", async () => {
  const fake = fakeCoze({ streamed: [] });
  const tags = [];
  const response = await projectReply({
    access: "unclosed-nonstream", projectId: "7000000000000000002",
    model: "glm-5.3-flash",
    messages: [{ role: "user", content: "北京天气" }],
    toolOptions, stream: false, reuseSession: false,
    signal: new AbortController().signal,
    fetcher: unclosedTagFetcher(fake, tags),
  });
  const reply = await response.json();
  assert.equal(reply.choices[0].finish_reason, "tool_calls");
  assert.equal(reply.choices[0].message.tool_calls[0].function.name, "get_weather");
  assert.deepEqual(
    JSON.parse(reply.choices[0].message.tool_calls[0].function.arguments),
    { city: "北京" },
  );
});

test("a streamed unclosed tool tag is recovered by flush", async () => {
  const fake = fakeCoze({ streamed: [] });
  const tags = [];
  const response = await projectReply({
    access: "unclosed-stream", projectId: "7000000000000000002",
    model: "glm-5.3-flash",
    messages: [{ role: "user", content: "北京天气" }],
    toolOptions, stream: true, reuseSession: false,
    signal: new AbortController().signal,
    fetcher: unclosedTagFetcher(fake, tags),
  });
  const body = await response.text();
  assert.match(body, /"tool_calls"/);
  assert.match(body, /"name":"get_weather"/);
  assert.match(body, /"finish_reason":"tool_calls"/);
});
