import assert from "node:assert/strict";
import test from "node:test";
import { CozeError, cozeFailure, errorBody, redact } from "../src/cli.mjs";

test("a depleted Coze account becomes a quota error the user can act on", () => {
  const error = cozeFailure({ code: "120000026", message: "[build_agent] 用户权益不足,请充值" });
  assert.equal(error.status, 429);
  assert.match(error.message, /模型额度不足/);
  assert.match(error.message, /用户权益不足/);
  assert.equal(errorBody(error).error.type, "rate_limit_error");
});

test("an expired credential asks for a new sign-in and clears Magpie auth", () => {
  const error = cozeFailure({ code: "700012006", message: "user not login" });
  assert.equal(error.status, 401);
  assert.equal(error.signIn, "expired");
  assert.match(error.message, /重新登录/);
  assert.equal(errorBody(error).error.type, "authentication_error");
});

test("a request error keeps its status and never leaks a token", () => {
  const error = cozeFailure({
    code: "E1101",
    message: "Bearer sat_secret123 rejected, bad project",
    status: 400,
  });
  assert.equal(error.status, 400);
  assert.doesNotMatch(error.message, /sat_secret123/);
  assert.equal(redact("pat_ABC-def123"), "[已隐藏]");
});

test("an unexplained failure stays an upstream error", () => {
  const error = cozeFailure({ code: "E5000", message: "socket hang up", status: 0 });
  assert.equal(error.status, 502);
  assert.match(error.message, /socket hang up/);
  assert.ok(error instanceof CozeError);
});
