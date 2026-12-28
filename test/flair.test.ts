import { test } from "node:test";
import assert from "node:assert/strict";
import { matchingFlair } from "../src/flair.ts";

const ASKED = ["ext tools", "plugins", "rice"];

test("flairs match in any case, with emoji and punctuation", () => {
    for (const text of ["RICE", "Rice", ":arch: rice", "🍚 Rice"]) assert.equal(matchingFlair({ text }, ASKED), "rice", text);
    for (const text of ["Ext Tools", "EXT. TOOLS", "ext-tools"]) assert.equal(matchingFlair({ text }, ASKED), "ext tools", text);
    for (const text of ["Plugins", "PLUGINS & TOOLS", "plugins/ext tools"]) assert.ok(matchingFlair({ text }, ASKED), text);
});

test("other flairs and missing flairs don't match", () => {
    for (const text of ["Price", "Riced", "Support", "Question", "Tools", "", undefined]) assert.equal(matchingFlair({ text }, ASKED), undefined, text);
    assert.equal(matchingFlair({ text: "Rice" }, []), undefined);
    assert.equal(matchingFlair({ text: "" }, ["", "&"]), undefined);
});

test("flairs match by template ID", () => {
    const id = "587d404a-7e68-11e9-bd12-0eb480af1d48";
    assert.equal(matchingFlair({ text: "Anything", templateId: id }, [id.toUpperCase()]), id.toUpperCase());
    assert.equal(matchingFlair({ text: "Anything", templateId: "other" }, [id]), undefined);
});
