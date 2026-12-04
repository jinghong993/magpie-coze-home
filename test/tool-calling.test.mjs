import assert from "node:assert/strict";
import test from "node:test";
import { inference } from "../src/inference.mjs";
import { messagesOf, requestOf } from "../src/home.mjs";

const tool = {
  type: "function",
  function: {
    name: "get_weather",
    description: "查询天气",
    parameters: { type: "object", properties: { city: { type: "string" } } },
  },
};

test("a request keeps the tool declarations and the tool choice", () => {
  const { messages, toolOptions } = requestOf({
    model: "m",
    tools: [tool],
    tool_choice: { type: "function", function: { name: "get_weather" } },
    parallel_tool_calls: false,
    messages: [{ role: "user", content: "北京天气" }],
  });
  assert.equal(messages.length, 1);
  assert.equal(toolOptions.active, true);
  assert.equal(toolOptions.parallelToolCalls, false);
  assert.deepEqual(toolOptions.toolChoice, { type: "function", function: { name: "get_weather" } });
});

test("a multi-turn tool conversation keeps the calls and the results", () => {
  const messages = messagesOf({
    model: "m",
    messages: [
      { role: "user", content: "北京天气" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"北京"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", name: "get_weather", content: "晴 25 度" },
    ],
  });
  assert.equal(messages.length, 3);
  assert.equal(messages[1].content, null);
  assert.equal(messages[1].tool_calls[0].function.name, "get_weather");
  assert.equal(messages[1].tool_calls[0].function.arguments, '{"city":"北京"}');
  assert.equal(messages[2].role, "tool");
  assert.equal(messages[2].tool_call_id, "call_1");
  assert.equal(messages[2].content, "晴 25 度");
});

test("the legacy function role becomes a tool result", () => {
  const messages = messagesOf({
    model: "m",
    messages: [{ role: "function", name: "get_weather", content: "晴" }],
  });
  assert.equal(messages[0].role, "tool");
  assert.equal(messages[0].name, "get_weather");
});

test("the direct channel passes the tools through and normalizes the developer role", async () => {
  let sent;
  await inference({
    access: "a", projectId: "p", signal: new AbortController().signal,
    body: {
      model: "m", stream: true, tools: [tool],
      tool_choice: "auto", parallel_tool_calls: false,
      messages: [{ role: "developer", content: "规则" }, { role: "user", content: "北京天气" }],
    },
    fetcher: async (_url, init) => {
      sent = JSON.parse(init.body);
      return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } });
    },
  });
  assert.equal(sent.tools.length, 1);
  assert.equal(sent.tools[0].function.name, "get_weather");
  assert.equal(sent.tool_choice, "auto");
  assert.equal(sent.parallel_tool_calls, false);
  assert.equal(sent.messages[0].role, "system");
  assert.equal(sent.messages[1].role, "user");
});

async function sentMessages(messages) {
  let sent;
  await inference({
    access: "a", projectId: "p", signal: new AbortController().signal,
    body: { model: "m", stream: true, messages },
    fetcher: async (_url, init) => {
      sent = JSON.parse(init.body);
      return new Response(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return sent.messages;
}

test("a mid-conversation developer message joins the leading system message", async () => {
  const messages = await sentMessages([
    { role: "system", content: "基础规则" },
    { role: "user", content: "北京天气" },
    { role: "developer", content: "已注册 mcp__freecad 工具命名空间" },
    { role: "user", content: "继续" },
  ]);
  assert.equal(messages.length, 3);
  assert.equal(messages[0].role, "system");
  assert.equal(messages[0].content, "基础规则\n\n已注册 mcp__freecad 工具命名空间");
  assert.equal(messages[1].role, "user");
  assert.equal(messages[2].role, "user");
  assert.ok(messages.every(message => message.role !== "developer"));
});

test("a mid-conversation developer message creates a leading system message", async () => {
  const messages = await sentMessages([
    { role: "user", content: "北京天气" },
    { role: "developer", content: "已注册 mcp__freecad 工具命名空间" },
  ]);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, "system");
  assert.equal(messages[0].content, "已注册 mcp__freecad 工具命名空间");
  assert.equal(messages[1].role, "user");
});

test("a leading developer message stays a system message in place", async () => {
  const messages = await sentMessages([
    { role: "developer", content: "规则" },
    { role: "user", content: "北京天气" },
  ]);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, "system");
  assert.equal(messages[0].content, "规则");
  assert.equal(messages[1].role, "user");
});

test("a direct tool call without any text is a successful reply", async () => {
  const response = await inference({
    access: "a", projectId: "p", signal: new AbortController().signal,
    body: {
      model: "m", stream: false, tools: [tool],
      messages: [{ role: "user", content: "北京天气" }],
    },
    fetcher: async () => new Response(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_9","type":"function","function":{"name":"get_weather","arguments":"{\\"city\\":\\"北京\\"}"}}]}}]}\n\n'
      + 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n'
      + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    ),
  });
  const data = await response.json();
  assert.equal(data.choices[0].finish_reason, "tool_calls");
  assert.equal(data.choices[0].message.content, null);
  assert.equal(data.choices[0].message.tool_calls[0].id, "call_9");
  assert.equal(data.choices[0].message.tool_calls[0].function.name, "get_weather");
  assert.deepEqual(JSON.parse(data.choices[0].message.tool_calls[0].function.arguments), { city: "北京" });
});

test("a direct stream that only carries tool calls still completes", async () => {
  const response = await inference({
    access: "a", projectId: "p", signal: new AbortController().signal,
    body: {
      model: "m", stream: true, tools: [tool],
      messages: [{ role: "user", content: "北京天气" }],
    },
    fetcher: async () => new Response(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{}"}}]}}]}\n\n'
      + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    ),
  });
  const text = await response.text();
  assert.match(text, /"tool_calls"/);
  assert.match(text, /"name":"get_weather"/);
  assert.match(text, /data: \[DONE\]/);
});
