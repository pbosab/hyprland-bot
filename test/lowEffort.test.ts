import { test } from "node:test";
import assert from "node:assert/strict";
import { detectUnrenderedMarkdown, isUnrenderedMarkdown } from "../src/lowEffort.ts";

const isBroken = (body: string, html = "") => isUnrenderedMarkdown(detectUnrenderedMarkdown(body, html));

test("literal bold text and headings are broken formatting", () => {
    assert.equal(isBroken("\\*\\*Features\\*\\* and \\*\\*Setup\\*\\*"), true);
    assert.equal(isBroken("\\## Setup\n\nThis is \\*\\*fast\\*\\*"), true);
    assert.equal(isBroken("", "<p>**Features** and **Setup**</p>"), true);
});

test("rendered formatting and one stray bold are fine", () => {
    assert.equal(isBroken("**Features** and **Setup**\n\n## Heading", "<p><strong>Features</strong></p><h2>Heading</h2>"), false);
    assert.equal(isBroken("\\*\\*Features\\*\\*"), false);
});

test("a config pasted without a code block is fine", () => {
    assert.equal(isBroken("\\### MONITORS ###\n\n\\# See the wiki\n\nmonitor=,preferred,auto,auto\n\n\\### AUTOSTART ###"), false);
    assert.equal(isBroken("", "<p>### MONITORS ###</p><p># See the wiki</p><p>monitor=,preferred,auto,auto</p>"), false);
});
