import { test } from "node:test";
import assert from "node:assert/strict";
import "./register.ts";
const { loadSettings } = await import("../src/settings.ts");

const load = (saved: Record<string, unknown>) => loadSettings({ getAll: async () => saved });

test("defaults: three flairs get the AI question, and there is no day rule", async () => {
    const s = await load({});
    assert.deepEqual(s.aiQuestionFlairs, ["RICE", "PLUGINS & TOOLS", "EXT TOOLS"]);
    assert.equal(s.dayRuleFlair, "");
    assert.equal(s.enabled.enableQueueCleanup, false);
    assert.ok(s.texts.aiQuestionAsk.includes("within 3 hours"));
});

test("the day is read from a select field and used in the message", async () => {
    const s = await load({ dayRuleFlair: " Rice ", dayRuleDay: ["Friday"] });
    assert.deepEqual([s.dayRuleFlair, s.dayRuleDay], ["Rice", "Friday"]);
    assert.ok(s.texts.dayRuleMsg.includes("on Fridays"));
    assert.equal((await load({ dayRuleDay: "Monday" })).dayRuleDay, "Monday");
    for (const bad of [[], ["Someday"], 3]) assert.equal((await load({ dayRuleDay: bad })).dayRuleDay, "Wednesday");
});

test("the flair list can be changed and emptied, and empty messages fall back", async () => {
    assert.deepEqual((await load({ aiQuestionFlairs: "Showcase, , Tools" })).aiQuestionFlairs, ["Showcase", "Tools"]);
    assert.deepEqual((await load({ aiQuestionFlairs: "" })).aiQuestionFlairs, []);
    assert.ok((await load({ aiQuestionAsk: " " })).texts.aiQuestionAsk.length > 50);
});
