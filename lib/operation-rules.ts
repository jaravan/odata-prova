// The operation rules of config.json, checked against the model

import { configError, type Config } from "./config.ts";
import { ruleMessages } from "./messages.ts";
import { suggest } from "./mock-rules.ts";
import type { Model } from "./model.ts";
import type { Rules } from "./protocol.ts";

// What an operation's rule may hold
const RULE_KEYS = ["set", "message", "delay", "fail"];
// The longest delay a rule may ask for: past it, a client or a test would have given up
const MAX_DELAY = 60_000;

function ruleDelay(written: unknown, where: string): number {
  if (
    typeof written !== "number" ||
    !Number.isInteger(written) ||
    written < 0 ||
    written > MAX_DELAY
  )
    throw configError(
      `${where}: a delay is a whole number of milliseconds, from 0 to ${MAX_DELAY}`,
    );
  return written;
}

// "fail": { "status": 503, "message": "...", "every": 3 } answers that status instead of
// running the operation, on every 3rd call (every call without every)
function ruleFail(
  written: unknown,
  where: string,
  name: string,
): { status: number; message: string; every: number } {
  const shape = `${where}: a fail is { "status": 503, "message": "...", "every": 3 }, with a status from 400 to 599`;
  if (!written || typeof written !== "object" || Array.isArray(written))
    throw configError(shape);
  const { status, message, every, ...others } = written as Record<
    string,
    unknown
  >;
  const extra = Object.keys(others)[0];
  if (extra)
    throw configError(`${where}.${extra}: ${shape.slice(where.length + 2)}`);
  if (
    typeof status !== "number" ||
    !Number.isInteger(status) ||
    status < 400 ||
    status > 599
  )
    throw configError(`${where}.status: a status is a number from 400 to 599`);
  if (message !== undefined && (typeof message !== "string" || !message))
    throw configError(`${where}.message: a message is a text`);
  if (
    every !== undefined &&
    (typeof every !== "number" || !Number.isInteger(every) || every < 1)
  )
    throw configError(
      `${where}.every: every is a whole number of calls, from 1`,
    );
  return {
    status,
    message: message ?? `${name} failed, as its rule in config.json says`,
    every: every ?? 1,
  };
}

// config.json's operations (see config.ts): { "<Name>": { "set": { "<Prop>": value } } } sets
// properties on the entity an operation acts on (Approve sets Status to Approved), and
// "message": { "success": "Approved" } answers with messages (see messages.ts), and
// "delay": 2000 sends the answer that many milliseconds later (see callOperation), and
// "fail": { "status": 503 } answers an error instead of running it (see ruleFail).
// Validated at startup, so a typo fails there instead of never applying.
function operationRules(model: Model, config: Config): Rules {
  const rules: Rules = {};
  const views = Object.values(model.operationViews);
  for (const [name, { file, ...rule }] of Object.entries(config.operations)) {
    const where = `${file}: operations.${name}`;
    for (const key of Object.keys(rule))
      if (!RULE_KEYS.includes(key))
        throw configError(
          `${where}.${key}: a rule has ${RULE_KEYS.slice(0, -1).join(", ")} and ${RULE_KEYS.at(-1)}`,
        );
    const ops = views
      .flatMap((v) => [...v.bound, ...Object.values(v.imports)])
      .filter((op) => op.name === name);
    if (!ops.length)
      throw configError(
        `${where}: the model has no operation of that name.${suggest(
          name,
          views.flatMap((v) =>
            [...v.bound, ...Object.values(v.imports)].map((op) => op.name),
          ),
        )}`,
      );
    rules[name] = {
      set: rule.set,
      ...(rule.message !== undefined && {
        messages: ruleMessages(rule.message, `${where}.message`),
      }),
      ...(rule.delay !== undefined && {
        delay: ruleDelay(rule.delay, `${where}.delay`),
      }),
      ...(rule.fail !== undefined && {
        fail: ruleFail(rule.fail, `${where}.fail`, name),
      }),
    };
    if (!rule.set) continue;
    // The entity type the operation acts on, from whichever protocol has it
    const type = ops
      .map((op) => op.binding?.entityType || op.bindsTo?.type)
      .find(Boolean);
    if (!type)
      throw configError(
        `${where}: no operation of that name acts on an entity, which set changes`,
      );
    for (const prop of Object.keys(rule.set || {}))
      if (!type.properties[prop])
        throw configError(
          `${file}: operations.${name}.set: ${type.name} has no property ${prop}`,
        );
      else if (type.keys.includes(prop))
        throw configError(
          `${file}: operations.${name}.set: ${prop} is a key of ${type.name}, which an operation can't change`,
        );
  }
  return rules;
}

export { operationRules };
