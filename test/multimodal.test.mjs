import assert from "node:assert/strict";
import test from "node:test";
import { messagesOf } from "../src/home.mjs";
import { normalizeTools } from "../src/tool-protocol.mjs";
import { projectPrompt } from "../src/project-chat.mjs";

test("a multimodal content array reaches the direct channel unchanged", () => {
  const content = [
    { type: "text", text: "看这张图" },
    { type: "image_url", image_url: { url: "https://example.com/a.png" } },
  ];
  const messages = messagesOf({ model: "m", messages: [{ role: "user", content }] });
  assert.deepEqual(messages[0].content, content);
});

test("a multimodal content array is refused by the extension channel", () => {
  const content = [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }];
  assert.throws(() => projectPrompt([{ role: "user", content }], { active: false }), {
    status: 400,
    message: /只接受文本聊天内容/,
  });
});

test("an MCP tool name with a namespace is accepted", () => {
  const name = `mcp__${"a".repeat(80)}:run`;
  const options = normalizeTools({
    tools: [{ type: "function", function: { name, parameters: { type: "object" } } }],
  });
  assert.equal(options.tools[0].function.name, name);
  assert.equal(options.active, true);
});

test("a built-in tool without a function is skipped", () => {
  const options = normalizeTools({
    tools: [
      { type: "web_search" },
      { type: "function", function: { name: "get_weather", parameters: { type: "object" } } },
    ],
  });
  assert.deepEqual(options.tools.map(tool => tool.function.name), ["get_weather"]);
});

test("a tool choice that names an undeclared function is refused", () => {
  assert.throws(() => normalizeTools({
    tools: [],
    tool_choice: { type: "function", function: { name: "get_weather" } },
  }), { status: 400, message: /未声明的函数/ });
});

test("an assistant message with text and tool calls separates them", () => {
  const prompt = projectPrompt([
    {
      role: "assistant",
      content: "我查一下",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"北京"}' } }],
    },
  ], { active: false });
  assert.match(prompt, /\[ASSISTANT]\n我查一下/);
  assert.match(prompt, /\[ASSISTANT_TOOL_CALL id="call_1" name="get_weather"]\n\{"city":"北京"\}/);
  assert.match(prompt, /\[ASSISTANT]\n我查一下\n\[ASSISTANT_TOOL_CALL/);
});

test("the tool call size counts towards the request limit", () => {
  const big = "x".repeat(600_000);
  const bigArguments = JSON.stringify({ data: big });
  assert.throws(() => messagesOf({
    model: "m",
    messages: [
      { role: "user", content: big },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "f", arguments: bigArguments } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "ok" },
    ],
  }), { status: 413 });
});
