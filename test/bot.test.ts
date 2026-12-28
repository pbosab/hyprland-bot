// Runs the bot's real triggers and jobs against a small in-memory Reddit.
import { test } from "node:test";
import assert from "node:assert/strict";
import "./register.ts";
import { WEEKDAYS, isWeekdaySomewhere } from "../src/weekday.ts";
await import("../src/main.ts");
const { triggers, jobs } = await import("@devvit/public-api") as any;

for (const level of ["log", "warn"] as const) console[level] = () => {};
const errors: unknown[][] = [];
console.error = (...args) => { errors.push(args); };

const today = WEEKDAYS[new Date().getUTCDay()];
const otherDay = WEEKDAYS.find(day => !isWeekdaySomewhere(day))!;
const BROKEN = "\\*\\*Features\\*\\* and \\*\\*Setup\\*\\*";

function world(settings: Record<string, unknown> = {}, postProps: Record<string, unknown> = {}) {
    errors.length = 0;
    const redis = new Map<string, string>();
    const comments = new Map<string, any>();
    const scheduled: { name: string, data: any, runAt?: Date }[] = [];
    const notes: any[] = [];
    let failSubmit = false;

    const moderated = (item: any) => Object.assign(item, {
        isRemoved: () => item.removed, isSpam: () => item.spam, isApproved: () => item.approved,
        async approve() { Object.assign(item, { approved: true, removed: false, removedBy: undefined, removedByCategory: undefined }); },
        async remove() { Object.assign(item, { approved: false, removed: true, removedBy: "hyprland-bot", removedByCategory: "moderator" }); },
        async lock() { item.locked = true; },
        async distinguish(sticky: boolean) { item.stickied = sticky; },
    });
    const addComment = (authorName: string, parentId: string, body: string) => {
        const id = `t1_${comments.size + 1}`;
        const c: any = moderated({ id, authorName, authorId: `t2_${authorName}`, parentId, postId: "t3_p", body, createdAt: new Date(), removed: false, spam: false, approved: false });
        c.edit = async ({ text }: any) => { c.body = text; };
        c.delete = async () => { comments.delete(id); };
        c.replies = { all: async () => [...comments.values()].filter(x => x.parentId === id) };
        comments.set(id, c);
        return c;
    };
    const post: any = moderated({
        id: "t3_p", authorName: "op", authorId: "t2_op", subredditName: "hyprland", body: "My setup", bodyHtml: "<p>My setup</p>",
        createdAt: new Date(Date.now() - 5000), removed: false, spam: false, approved: false, flair: { text: "RICE" }, ...postProps,
    });

    const context: any = {
        settings: { getAll: async () => settings },
        redis: {
            get: async (k: string) => redis.get(k),
            set: async (k: string, v: string, o: any = {}) => { if (!(o.nx && redis.has(k))) redis.set(k, v); },
            del: async (k: string) => { redis.delete(k); },
            incrBy: async (k: string, n: number) => { const v = Number(redis.get(k) ?? 0) + n; redis.set(k, String(v)); return v; },
            expire: async () => {},
        },
        scheduler: { runJob: async (job: any) => { scheduled.push(job); return "id"; }, listJobs: async () => [], cancelJob: async () => {} },
        reddit: {
            getPostById: async () => post,
            getCommentById: async (id: string) => comments.get(id),
            getComments: () => ({ all: async () => [...comments.values()] }),
            getAppUser: async () => ({ username: "hyprland-bot" }),
            addModNote: async (n: any) => { notes.push(n); },
            submitComment: async ({ id, text }: any) => { if (failSubmit) throw new Error("no"); return addComment("hyprland-bot", id, text); },
        },
    };
    const botComments = () => [...comments.values()].filter(c => c.authorName === "hyprland-bot");
    return {
        post, comments, scheduled, notes, redis, botComments, context,
        set failSubmit(v: boolean) { failSubmit = v; },
        // Run the waiting jobs with this name; returns how many there were
        async run(name: string) {
            const due = scheduled.filter(j => j.name === name);
            for (const job of due) { scheduled.splice(scheduled.indexOf(job), 1); }
            await Promise.all(due.map(job => jobs[name](job, context)));
            return due.length;
        },
        submit: (author: any = { name: "op", id: "t2_op" }) => triggers.PostSubmit({ post: { id: "t3_p" }, author }, context),
        async flair(text: string) { post.flair = { text }; await triggers.PostFlairUpdate({ post: { id: "t3_p" } }, context); },
        async reply(body: string, author = "op", to = botComments()[0]) {
            const c = addComment(author, to.id, body);
            await triggers.CommentSubmit({ comment: { id: c.id, parentId: to.id, spam: false }, author: { id: `t2_${author}` }, post: { authorId: "t2_op" } }, context);
            return c;
        },
    };
}

async function submitted(settings = {}, postProps = {}) {
    const w = world(settings, postProps);
    await w.submit();
    assert.equal(await w.run("delayed_post_check"), 1);
    return w;
}

for (const flair of ["RICE", "PLUGINS & TOOLS", "EXT TOOLS"]) {
    test(`a ${flair} post is removed and asked about AI`, async () => {
        const w = await submitted({}, { flair: { text: flair } });
        assert.equal(w.post.removed, true);
        assert.equal(w.botComments().length, 1);
        assert.match(w.botComments()[0].body, /reply "No AI"/);
        assert.equal(w.botComments()[0].stickied, true);
        assert.deepEqual(errors, []);
    });
}

test("posts with other flairs, or none, are left alone", async () => {
    for (const flair of [{ text: "SUPPORT" }, { text: "Question" }, undefined]) {
        const w = await submitted({}, { flair });
        assert.equal(w.post.removed, false);
        assert.equal(w.comments.size, 0);
    }
    assert.deepEqual(errors, []);
});

test("answering approves the post; a plain No AI is hidden, an explanation stays", async () => {
    let w = await submitted();
    let reply = await w.reply("No AI");
    assert.deepEqual([w.post.removed, w.post.approved, reply.removed], [false, true, true]);
    assert.match(w.botComments()[0].body, /no AI was used/);

    w = await submitted();
    reply = await w.reply("Claude wrote the waybar script");
    assert.deepEqual([w.post.approved, reply.removed, reply.locked], [true, false, true]);
    assert.deepEqual(errors, []);
});

test("someone else's reply, or a copy of the question, doesn't approve the post", async () => {
    const w = await submitted();
    await w.reply("No AI", "stranger");
    assert.equal(w.post.removed, true);
    const fake = await w.reply("whatever", "stranger");
    fake.body = w.botComments()[0].body;
    await w.reply("No AI", "op", fake);
    assert.equal(w.post.removed, true);
});

test("without an answer the post stays removed, and a late reply doesn't approve it", async () => {
    const w = await submitted();
    assert.equal(await w.run("ai_answer_timeout"), 1);
    assert.equal(w.post.removed, true);
    assert.equal(w.botComments().length, 2);
    await w.reply("No AI");
    assert.equal(w.post.removed, true);
    assert.deepEqual(errors, []);
});

test("day rule: the flair is removed on other days and allowed on its day", async () => {
    let w = await submitted({ dayRuleFlair: "showcase", dayRuleDay: [otherDay] }, { flair: { text: "Showcase" } });
    assert.equal(w.post.removed, true);
    assert.ok(w.botComments()[0].body.includes(`"Showcase" flair are only allowed on ${otherDay}s`));
    assert.equal(w.notes.length, 1);

    w = await submitted({ dayRuleFlair: "showcase", dayRuleDay: [today] }, { flair: { text: "Showcase" } });
    assert.equal(w.post.removed, false);

    w = await submitted({ dayRuleFlair: "showcase", dayRuleDay: [otherDay] }, { flair: { text: "Support" } });
    assert.equal(w.post.removed, false);
    assert.deepEqual(errors, []);
});

test("a day rule removal comes instead of the AI question", async () => {
    const w = await submitted({ dayRuleFlair: "rice", dayRuleDay: [otherDay] });
    assert.equal(w.botComments().length, 1);
    assert.equal(w.scheduled.length, 0);
});

test("broken formatting is removed with any flair", async () => {
    const w = await submitted({}, { flair: { text: "Support" }, body: BROKEN });
    assert.equal(w.post.removed, true);
    assert.match(w.botComments()[0].body, /formatting is broken/);
});

test("adding the flair after posting still gets the AI question, once", async () => {
    const w = await submitted({}, { flair: undefined });
    assert.equal(w.post.removed, false);
    await w.flair("Rice");
    await w.flair("PLUGINS & TOOLS");
    assert.equal(await w.run("flair_check"), 1); // both changes share a job
    assert.equal(w.post.removed, true);
    assert.equal(w.botComments().length, 1);

    await w.reply("No AI");
    await w.flair("Rice");
    await w.run("flair_check");
    assert.equal(w.post.approved, true);
    assert.equal(w.botComments().length, 1);
    assert.deepEqual(errors, []);
});

test("two checks at the same time ask only once", async () => {
    const w = world();
    await w.submit();
    await w.flair("Rice");
    await Promise.all([w.run("delayed_post_check"), w.run("flair_check")]);
    assert.equal(w.botComments().length, 1);
});

test("changing to the day rule's flair closes a waiting AI question", async () => {
    const w = await submitted({ dayRuleFlair: "showcase", dayRuleDay: [otherDay] });
    await w.flair("Showcase");
    await w.run("flair_check");
    assert.match(w.botComments()[0].body, /no longer applies/);
    await w.reply("No AI");
    assert.equal(w.post.removed, true);
    assert.deepEqual(errors, []);
});

test("flair changes on old, mod-approved, mod-removed or app posts are ignored", async () => {
    let w = world({}, { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) });
    await w.flair("Rice");
    assert.equal(w.scheduled.length, 0);

    w = world({}, { approved: true });
    await w.flair("Rice");
    await w.run("flair_check");
    assert.equal(w.comments.size, 0);

    w = world({}, { removed: true, removedBy: "a_mod", removedByCategory: "moderator" });
    await w.flair("Rice");
    await w.run("flair_check");
    assert.equal(w.comments.size, 0);

    w = world();
    await w.submit({ name: "some-app", id: "t2_app", accountType: 3 });
    await w.flair("Rice");
    assert.equal(w.scheduled.length, 0);
});

test("a filtered post is asked but never approved by the bot", async () => {
    const w = await submitted({}, { removed: true, removedByCategory: "automod_filtered", removedBy: "AutoModerator" });
    assert.equal(w.post.removedByCategory, "automod_filtered");
    await w.reply("No AI");
    assert.equal(w.post.approved, false);
    assert.match(w.botComments()[1].body, /reviewed by a moderator/);
});

test("if the question can't be posted, the post stays up and can be asked later", async () => {
    const w = world();
    w.failSubmit = true;
    await w.submit();
    await w.run("delayed_post_check"); // waits 2s before it looks for the comment
    assert.equal(w.post.removed, false);
    w.failSubmit = false;
    await w.flair("Rice");
    await w.run("flair_check");
    assert.equal(w.botComments().length, 1);
});

test("an edit that breaks the formatting removes the post, even after its approval", async () => {
    const w = await submitted({}, { flair: { text: "Support" }, createdAt: new Date(Date.now() - 120_000) });
    w.post.body = BROKEN;
    await triggers.PostUpdate({ post: { id: "t3_p" }, previousBody: "My setup" }, w.context);
    assert.equal(w.post.removed, true);
    assert.deepEqual(errors, []);
});
