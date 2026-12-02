import assert from "node:assert/strict";
import test from "node:test";
import {
  createToolCallParser, createToolTag, normalizeTools, toolInstructions,
} from "../src/tool-protocol.mjs";

const weather = {
  type: "function",
  function: {
    name: "get_weather",
    description: "查询天气",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
};
const clock = { type: "function", function: { name: "get_time", parameters: { type: "object" } } };

test("tools are read from the current and the legacy shape", () => {
  const current = normalizeTools({ tools: [weather, clock] });
  assert.deepEqual(current.tools.map(tool => tool.function.name), ["get_weather", "get_time"]);
  assert.equal(current.active, true);
  assert.equal(current.parallelToolCalls, true);

  const legacy = normalizeTools({ functions: [weather.function, clock.function] });
  assert.deepEqual(legacy.tools.map(tool => tool.function.name), ["get_weather", "get_time"]);
  assert.deepEqual(legacy.tools[0].function.parameters, weather.function.parameters);
});

test("tool choice is normalized from both spellings", () => {
  assert.equal(normalizeTools({ tools: [weather], tool_choice: "none" }).toolChoice, "none");
  assert.equal(normalizeTools({ tools: [weather], tool_choice: "auto" }).toolChoice, "auto");
  assert.equal(normalizeTools({ tools: [weather], tool_choice: "required" }).toolChoice, "required");
  assert.deepEqual(
    normalizeTools({ tools: [weather], tool_choice: { type: "function", function: { name: "get_weather" } } }).toolChoice,
    { type: "function", function: { name: "get_weather" } },
  );
  assert.deepEqual(
    normalizeTools({ tools: [weather], function_call: { name: "get_weather" } }).toolChoice,
    { type: "function", function: { name: "get_weather" } },
  );
  assert.equal(normalizeTools({ tools: [weather], function_call: "none" }).toolChoice, "none");
});

test("tools are inactive without declarations or when the choice is none", () => {
  assert.equal(normalizeTools({}).active, false);
  assert.equal(normalizeTools({ tools: [weather], tool_choice: "none" }).active, false);
  assert.equal(normalizeTools({ tools: [weather] }).parallelToolCalls, true);
  assert.equal(normalizeTools({ tools: [weather], parallel_tool_calls: false }).parallelToolCalls, false);
});

test("invalid tool declarations are refused", () => {
  assert.throws(() => normalizeTools({ tools: "nope" }), { status: 400 });
  assert.throws(() => normalizeTools({ functions: "nope" }), { status: 400 });
  assert.throws(() => normalizeTools({ tools: [{ type: "function", function: { description: "无名字" } }] }), { status: 400 });
  assert.throws(() => normalizeTools({ tools: [weather, weather] }), { status: 400 });
  assert.throws(() => normalizeTools({ tools: [weather], tool_choice: "sometimes" }), { status: 400 });
  assert.throws(() => normalizeTools({ tools: [weather], tool_choice: { type: "function", function: { name: "other" } } }), {
    status: 400,
  });
});

test("the tag is random per request and the instructions name it", () => {
  const first = createToolTag();
  const second = createToolTag();
  assert.match(first, /^coze_tool_call_[0-9a-f]{4}$/);
  assert.notEqual(first, second);
  const instructions = toolInstructions({
    tools: normalizeTools({ tools: [weather] }).tools,
    toolChoice: "required",
    parallelToolCalls: false,
    tag: first,
  });
  assert.match(instructions, new RegExp(`<${first}>`));
  assert.match(instructions, /get_weather/);
  assert.match(instructions, /必须至少输出一个工具调用标签/);
  assert.match(instructions, /最多输出一个工具调用标签/);
});

function parserFor(overrides = {}) {
  const tag = "coze_tool_call_abcd";
  return {
    tag,
    parser: createToolCallParser({
      tag,
      allowedNames: ["get_weather", "get_time"],
      parallelToolCalls: true,
      makeId: () => "call_fixed",
      ...overrides,
    }),
  };
}

test("a tag split across chunks is not leaked into the text", () => {
  const { tag, parser } = parserFor();
  const events = [
    ...parser.push("好的，<"),
    ...parser.push("coze_tool_call_"),
    ...parser.push(`abcd>{"name":"get_weather","arguments":{"city":"北京"}}<`),
    ...parser.push(`/coze_tool_call_abcd>`),
  ];
  const text = events.filter(event => event.type === "text").map(event => event.text).join("");
  const calls = events.filter(event => event.type === "tool_call");
  assert.equal(text, "好的，");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].call.function.name, "get_weather");
  assert.equal(calls[0].call.function.arguments, '{"city":"北京"}');
  assert.equal(calls[0].call.id, "call_fixed");
  assert.equal(calls[0].call.index, 0);
});

test("several parallel tool calls are all reported", () => {
  const { tag, parser } = parserFor();
  const events = [
    ...parser.push(`<${tag}>{"name":"get_weather","arguments":{"city":"北京"}}</${tag}>`),
    ...parser.push(`<${tag}>{"name":"get_time","arguments":{}}</${tag}>`),
  ];
  const calls = events.filter(event => event.type === "tool_call");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].call.index, 0);
  assert.equal(calls[1].call.index, 1);
  assert.equal(calls[1].call.function.name, "get_time");
  assert.equal(calls[1].call.function.arguments, "{}");
});

test("parallel tool calls are limited to one when disabled", () => {
  const { tag, parser } = parserFor({ parallelToolCalls: false });
  const events = [
    ...parser.push(`<${tag}>{"name":"get_weather","arguments":{}}</${tag}>`),
    ...parser.push(`<${tag}>{"name":"get_time","arguments":{}}</${tag}>`),
  ];
  const calls = events.filter(event => event.type === "tool_call");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].call.function.name, "get_weather");
});

test("a forced tool name rejects every other tool", () => {
  const { tag, parser } = parserFor({ forcedName: "get_time" });
  const events = [
    ...parser.push(`<${tag}>{"name":"get_weather","arguments":{}}</${tag}>`),
    ...parser.push(`<${tag}>{"name":"get_time","arguments":{}}</${tag}>`),
  ];
  const calls = events.filter(event => event.type === "tool_call");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].call.function.name, "get_time");
});

test("malformed payloads degrade to plain text instead of breaking the client", () => {
  const { tag, parser } = parserFor();
  const broken = [...parser.push(`<${tag}>{"name":"get_weather"</${tag}>`)];
  assert.equal(broken.filter(event => event.type === "tool_call").length, 0);
  assert.match(broken.map(event => event.text).join(""), /get_weather/);

  const unknown = [...parser.push(`<${tag}>{"name":"other","arguments":{}}</${tag}>`)];
  assert.equal(unknown.filter(event => event.type === "tool_call").length, 0);
  assert.match(unknown.map(event => event.text).join(""), /other/);
});

test("a fenced JSON payload is still understood", () => {
  const { tag, parser } = parserFor();
  const events = [...parser.push(`<${tag}>\`\`\`json\n{"name":"get_weather","arguments":{"city":"上海"}}\n\`\`\`</${tag}>`)];
  const calls = events.filter(event => event.type === "tool_call");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].call.function.arguments, '{"city":"上海"}');
});

test("an injected or stale tag never triggers a tool call", () => {
  const { parser } = parserFor();
  const events = [
    ...parser.push('<coze_tool_call_0000>{"name":"get_weather","arguments":{}}</coze_tool_call_0000>'),
    ...parser.push('普通文本'),
  ];
  assert.equal(events.filter(event => event.type === "tool_call").length, 0);
  assert.match(events.map(event => event.text).join(""), /get_weather/);
});

test("flush returns the remaining text and an unclosed tag", () => {
  const { tag, parser } = parserFor();
  const events = [...parser.push(`前缀<${tag}>{"name":"get_weath`), ...parser.flush()];
  const text = events.map(event => event.text).join("");
  assert.match(text, /前缀/);
  assert.match(text, /get_weath/);
});