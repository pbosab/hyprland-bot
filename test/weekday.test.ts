import { test } from "node:test";
import assert from "node:assert/strict";
import { WEEKDAYS, isWeekdaySomewhere } from "../src/weekday.ts";

test("a day lasts from its start in UTC+14 to its end in UTC-12", () => {
    const wed = (iso: string) => isWeekdaySomewhere("Wednesday", new Date(iso));
    assert.equal(wed("2026-12-29T09:59:59Z"), false); // Tuesday
    assert.equal(wed("2026-12-29T10:00:00Z"), true);
    assert.equal(wed("2026-12-30T12:00:00Z"), true);  // Wednesday
    assert.equal(wed("2026-12-31T11:59:59Z"), true);
    assert.equal(wed("2026-12-31T12:00:00Z"), false); // Thursday
});

test("every day works, also across the end of the week", () => {
    const sundayNoon = Date.parse("2026-12-27T12:00:00Z");
    WEEKDAYS.forEach((day, i) => {
        const noon = sundayNoon + i * 24 * 60 * 60 * 1000;
        assert.equal(isWeekdaySomewhere(day, new Date(noon)), true, day);
        assert.equal(isWeekdaySomewhere(day, new Date(noon + 3 * 24 * 60 * 60 * 1000)), false, day);
    });
});
