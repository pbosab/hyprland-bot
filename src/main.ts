// hyprland-bot: moderation bot for r/hyprland, based on Asimov's Auditor (see README.md).
import { Devvit, type Comment, type Post, type RedditAPIClient, type TriggerContext } from "@devvit/public-api";
import { detectUnrenderedMarkdown, isUnrenderedMarkdown } from "./lowEffort";
import { isNoAiAnswer } from "./answers";
import { exemptionReason } from "./exempt";
import { matchingFlair } from "./flair";
import { SETTINGS, loadSettings, type AppSettings } from "./settings";
import { isWeekdaySomewhere } from "./weekday";

Devvit.configure({
    redditAPI: true,
    redis: true,
});

// Mod-editable settings: switches, limits, removal reasons and every message the bot posts (see settings.ts)
Devvit.addSettings(SETTINGS);

// The handlers' context, minus the parts that only exist in the UI
type Ctx = Pick<TriggerContext, "reddit" | "redis" | "settings" | "scheduler">;

// Settings are read fresh for every event, so changes apply right away
function getSettings(ctx: Ctx): Promise<AppSettings> {
    return loadSettings({ getAll: () => withRetry("settings.getAll", () => ctx.settings.getAll()) });
}

// --- Tracking the bot's comments ---
// Since the messages can be changed in the settings, the bot's AI question and review notice are tracked by
// comment ID in Redis instead of by their text. Keys expire after 30 days.
const TRACKING_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const aiQuestionKey = (commentId: string) => `aiq:${commentId}`;  // "pending" | "done"
const postQuestionKey = (postId: string) => `aiq_post:${postId}`; // ID of the post's AI question comment
const askedKey = (postId: string) => `aiq_asked:${postId}`;       // counter, so a post is asked only once (see askAiQuestion)
const reviewNoticeKey = (postId: string) => `notice:${postId}`;   // ID of the post's review notice comment
const reapproveKey = (postId: string) => `reapprove:${postId}`;   // set while the bot's approval may still need a recheck
const earlyEditKey = (postId: string) => `early_edit:${postId}`;  // the original body (JSON) while early_edit_check is scheduled
const appPostKey = (postId: string) => `app_post:${postId}`;       // set for posts that were exempt when submitted (only then is the account type known)
const flairCheckKey = (postId: string) => `flair_check:${postId}`; // set while flair_check is scheduled

// Edits in a post's first minute are checked together once that minute is over, so the check can't collide with
// delayed_post_check, which may still be running
const EARLY_EDIT_MS = 60 * 1000;

// Flair changes are checked on posts up to this age, and not before the post's first check is over
const FLAIR_CHECK_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FLAIR_CHECK_MIN_AGE_MS = 30 * 1000;

// How long after approving a post the bot checks that the approval stuck (see verify_approval)
const VERIFY_APPROVAL_DELAY_MS = 2 * 60 * 1000;

// removedByCategory values for posts held by a filter and waiting in the mod queue (not removed by a person):
// "reddit" = Reddit's spam / reputation filters, "automod_filtered" = AutoModerator `action: filter`
const FILTER_REMOVAL_CATEGORIES = ["reddit", "automod_filtered"];

// removedByCategory values for content Reddit itself took down (shown as "[ Removed by Reddit ]"). Mods can't
// approve these, so the bot removes them from the mod queue (see queue_cleanup).
const REDDIT_TAKEDOWN_CATEGORIES = ["content_takedown", "anti_evil_ops", "community_ops", "copyright_takedown"];
const QUEUE_CLEANUP_CRON = "*/15 * * * *"; // every 15 minutes

const isRateLimitError = (message: string) => message.includes("RESOURCE_EXHAUSTED");
const isTransientError = (message: string) =>
    isRateLimitError(message) || message.includes("13 INTERNAL") || message.includes("500 Internal Server Error");
const retryDelayMs = (message: string, attempt: number) => isRateLimitError(message) ? 6000 : 1000 * attempt;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Helper: Retry a Reddit API call on transient errors (gRPC "13 INTERNAL" / 500s and "8 RESOURCE_EXHAUSTED" rate limits).
// Only use this for calls that are safe to repeat (reads, approve, remove, lock, edit, distinguish) — NOT submitComment,
// which can fail with a 500 *after* the comment was created and would then post a duplicate (see submitCommentOnce).
async function withRetry<T>(label: string, fn: () => Promise<T>, attempts = 3): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await fn();
        } catch (error) {
            const message = String((error as Error)?.message ?? error);
            if (!isTransientError(message) || attempt >= attempts) throw error;
            const delayMs = retryDelayMs(message, attempt);
            console.warn(`[RETRY] ${label} failed (attempt ${attempt}/${attempts}), retrying in ${delayMs}ms: ${message}`);
            await sleep(delayMs);
        }
    }
}

// Like withRetry, but a final failure is only logged. For finishing touches (pin, lock, ...) that must not stop what comes after them.
async function bestEffort(label: string, fn: () => Promise<unknown>): Promise<void> {
    try {
        await withRetry(label, fn);
    } catch (e) {
        console.error(`[ERROR] ${label} failed, continuing:`, e);
    }
}

// Compares only letters and digits, since Reddit may return a comment with other whitespace or encoded characters ("&amp;")
function isSameText(a: string, b: string): boolean {
    const plain = (text: string) => text.replace(/&(?:amp|lt|gt);/g, "").replace(/[^\p{L}\p{N}]+/gu, "");
    return plain(a) === plain(b);
}

// Post a top-level comment exactly once. submitComment can report an error *after* the comment was created, so
// after an error this looks for the comment first and only tries again if it isn't there.
async function submitCommentOnce(ctx: Ctx, postId: string, text: string): Promise<Comment> {
    const startedAt = Date.now();
    for (let attempt = 1; ; attempt++) {
        try {
            return await ctx.reddit.submitComment({ id: postId, text });
        } catch (error) {
            const message = String((error as Error)?.message ?? error);
            console.warn(`[RETRY] submitComment on ${postId} failed (attempt ${attempt}/3): ${message}`);
            await sleep(Math.max(2000, retryDelayMs(message, attempt))); // new comments take a moment to be listed

            // If this lookup fails, it throws: without knowing whether the comment exists, trying again could post it twice
            const appUser = await withRetry("getAppUser", () => ctx.reddit.getAppUser());
            const [created] = await findBotComments(ctx.reddit, postId, appUser.username.toLowerCase(),
                c => c.createdAt.getTime() >= startedAt - 10_000 && isSameText(c.body, text), "new");
            if (created) {
                console.log(`[COMMENT FOUND] ${created.id} on ${postId} was created despite the error.`);
                return created;
            }
            if (!isTransientError(message) || attempt >= 3) throw error;
        }
    }
}

// Tell the other mods why a post was removed: with the removal reason, or as a normal mod note if there is no removal
// reason or Reddit rejects it (the IDs are different in every subreddit). Never throws.
async function leaveRemovalNote(ctx: Ctx, post: Post, reasonId: string, note: string): Promise<void> {
    const modNote = `${note} [hyprland-bot]`;
    if (reasonId) {
        try {
            await withRetry("addRemovalNote", () => post.addRemovalNote({ reasonId, modNote }));
            console.log(`[MOD NOTE ADDED] for post ${post.id}`);
            return;
        } catch (e) {
            console.warn(`[MOD NOTE] Removal reason ${reasonId} didn't work for ${post.id}, leaving a normal mod note instead:`, e);
        }
    }
    try {
        await ctx.reddit.addModNote({
            subreddit: post.subredditName,
            user: post.authorName,
            redditId: post.id,
            note: modNote.slice(0, 250), // Reddit's limit
        });
        console.log(`[MOD NOTE ADDED] for post ${post.id} (without a removal reason)`);
    } catch (e) {
        console.error(`[MOD NOTE ERROR] Failed to add a mod note for ${post.id}:`, e);
    }
}

// Remove a post for breaking a rule: a distinguished, locked comment explaining why, and a removal reason + mod note.
// The comment comes first, so a failed call can't leave the post removed without an explanation.
async function removeForRule(
    ctx: Ctx,
    post: Post,
    rule: { reasonId: string, modNote: string, message: string, log: string },
): Promise<void> {
    // A rule removal is deliberate: verify_approval must not undo it
    await ctx.redis.del(reapproveKey(post.id));
    const comment = await submitCommentOnce(ctx, post.id, rule.message);
    await withRetry("post.remove", () => post.remove());
    console.log(`[POST REMOVED] Post ${post.id} removed: ${rule.log}`);

    await bestEffort("comment.distinguish", () => comment.distinguish(true));
    await bestEffort("comment.lock", () => comment.lock()); // Lock the comment so users can't reply to it
    await bestEffort("comment.approve", () => comment.approve()); // Keep it out of the mod queue
    await leaveRemovalNote(ctx, post, rule.reasonId, rule.modNote);
}

// Why the rule checks run: a new post, an edited body, or a changed flair
type CheckCause = { kind: "new" } | { kind: "edit", previousBody: string } | { kind: "flair" };

// The rule checks (day rule, broken AI formatting). Removes the post and returns true if one of them fails. Edits and
// flair changes only run the check they can affect, so a moderator's earlier approval of the rest isn't undone.
async function runRuleChecks(ctx: Ctx, config: AppSettings, post: Post, cause: CheckCause): Promise<boolean> {
    const { texts, enabled, reasons } = config;
    const body = post.body ?? "";
    const bodyHtml = post.bodyHtml ?? "";
    const flairName = post.flair?.text || post.flair?.templateId || "";
    const suffix = cause.kind === "edit" ? " after edit" : cause.kind === "flair" ? " after flair change" : "";
    console.log(`[CHECK] Post ${post.id}${suffix}: body ${body.length} chars, flair: "${flairName}".`);

    // --- 1. DAY RULE: one flair that's only allowed on one day of the week ---
    if (enabled.enableDayRule && cause.kind !== "edit" && config.dayRuleFlair !== "" &&
        matchingFlair({ text: post.flair?.text, templateId: post.flair?.templateId }, [config.dayRuleFlair])) {
        if (!isWeekdaySomewhere(config.dayRuleDay)) {
            await removeForRule(ctx, post, {
                reasonId: reasons.reasonDayRule,
                modNote: `Flair "${flairName}" is only allowed on ${config.dayRuleDay}s${suffix}`,
                message: texts.dayRuleMsg.replaceAll("{flair}", () => flairName),
                log: `flair "${flairName}" used outside ${config.dayRuleDay}${suffix}.`,
            });
            return true;
        }
        console.log(`[DAY RULE] Passed. It is ${config.dayRuleDay} somewhere.`);
    }

    // --- 2. LOW EFFORT CHECK: AI-formatted text with unrendered markdown (literal **bold** / ## headings) ---
    if (enabled.enableFormattingCheck && cause.kind !== "flair") {
        const markdown = detectUnrenderedMarkdown(body, bodyHtml);
        const wasAlreadyBroken = cause.kind === "edit" && isUnrenderedMarkdown(detectUnrenderedMarkdown(cause.previousBody, undefined));
        if (isUnrenderedMarkdown(markdown) && !wasAlreadyBroken) {
            await removeForRule(ctx, post, {
                reasonId: reasons.reasonLowEffort,
                modNote: `Unrendered markdown (${markdown.bold}x **, ${markdown.headings}x #)${suffix}`,
                message: texts.lowEffortFormattingMsg,
                log: `low effort, unrendered markdown (bold: ${markdown.bold}, headings: ${markdown.headings})${suffix}.`,
            });
            return true;
        }
    }

    return false;
}

// Ask OP how AI was used, and remove the post until they answer. Only for posts with one of the flairs in the
// settings, and only once per post, even if two jobs get here at the same time.
async function askAiQuestion(ctx: Ctx, config: AppSettings, post: Post, isFiltered: boolean): Promise<void> {
    if (!config.enabled.enableAiQuestion) {
        console.log(`[AI QUESTION OFF] Post ${post.id} passed the rule checks; the AI question is turned off in the settings.`);
        return;
    }
    const flair = matchingFlair({ text: post.flair?.text, templateId: post.flair?.templateId }, config.aiQuestionFlairs);
    if (flair === undefined) {
        console.log(`[AI QUESTION SKIPPED] Post ${post.id} passed the rule checks; its flair ("${post.flair?.text ?? ""}") doesn't get the AI question.`);
        return;
    }
    if (await ctx.redis.incrBy(askedKey(post.id), 1) !== 1) {
        console.log(`[AI QUESTION SKIPPED] Post ${post.id} was already asked.`);
        return;
    }
    await bestEffort("expire askedKey", () => ctx.redis.expire(askedKey(post.id), TRACKING_TTL_MS / 1000));

    // Ask first, remove second, so a failed call can't leave the post removed without an explanation
    const hours = config.aiAnswerTimeoutHours;
    let comment: Comment;
    try {
        comment = await submitCommentOnce(ctx, post.id, config.texts.aiQuestionAsk);
    } catch (e) {
        await ctx.redis.del(askedKey(post.id)); // not asked after all
        throw e;
    }
    await trackAiQuestion(ctx, post.id, comment.id);

    // Remove the post for good if OP doesn't answer in time
    try {
        await ctx.scheduler.runJob({
            name: 'ai_answer_timeout',
            data: { postId: post.id, commentId: comment.id, hours },
            runAt: new Date(Date.now() + hours * 60 * 60 * 1000),
        });
        console.log(`[TIMEOUT SCHEDULED] Post ${post.id} will be removed in ${hours}h if OP doesn't answer.`);
    } catch (e) {
        console.error(`[ERROR] Failed to schedule ai_answer_timeout for ${post.id}:`, e);
    }

    if (isFiltered) {
        // Already removed by the filter. Don't remove it again, or it would leave the mod queue.
        console.log(`[POST KEPT IN QUEUE] Post ${post.id} is filtered (Category: ${post.removedByCategory}); not removing, only asking the AI question.`);
    } else {
        await withRetry("post.remove", () => post.remove());
        console.log(`[POST REMOVED] Post ${post.id} (flair "${flair}") removed pending AI explanation.`);
    }

    await bestEffort("comment.distinguish", () => comment.distinguish(true));
    console.log(`[COMMENT PINNED] Pinned comment added to post ${post.id}`);
}

// Why the bot leaves this post alone, or undefined for normal posts. Only trigger events know the author's account type.
function getExemption(post: Post, config: AppSettings, accountType?: unknown): string | undefined {
    return exemptionReason({
        authorName: post.authorName,
        accountType,
        flairText: post.flair?.text,
        flairTemplateId: post.flair?.templateId,
    }, config);
}

// 1. Define the background job that runs AFTER the 5 seconds
Devvit.addSchedulerJob({
    name: 'delayed_post_check',
    onRun: async (event, context) => {
        try {
            const postId = event.data!.postId as string;
            const post = await withRetry("getPostById", () => context.reddit.getPostById(postId));

            // Posts by apps never get here (see PostSubmit). The flair is only known now, on the freshly loaded post.
            const config = await getSettings(context);
            const exempt = getExemption(post, config);
            if (exempt) {
                console.log(`[SKIPPED] Post ${post.id} is exempt: ${exempt}.`);
                return;
            }

            // Posts held by Reddit's filters (e.g. reputation/spam filter) or AutoModerator's filter are waiting in the
            // mod queue. We still run the full routine on them (so OP gets the AI question), but never remove them for
            // the AI question (a mod removal would take them out of the queue) and never approve them later.
            // Anything else that is already removed (by a moderator, the author, Reddit admins, ...) is left alone.
            const isFiltered = FILTER_REMOVAL_CATEGORIES.includes(post.removedByCategory ?? "");
            if (!isFiltered && (post.isRemoved() || post.isSpam() || post.removedByCategory)) {
                console.log(`[SKIPPED] Post ${post.id} was already removed (Category: ${post.removedByCategory ?? "none"}, spam: ${post.isSpam()}, removedBy: ${post.removedBy ?? "none"}). Not interacting.`);
                return;
            }
            if (isFiltered) {
                console.log(`[FILTERED] Post ${post.id} is held by a filter (Category: ${post.removedByCategory}, spam: ${post.isSpam()}). Running checks, but it will stay in the mod queue.`);
            }

            if (await runRuleChecks(context, config, post, { kind: "new" })) return; // Don't ask the AI question if removed
            await askAiQuestion(context, config, post, isFiltered);

        } catch (error) {
            console.error(`[ERROR] in delayed_post_check:`, error);
        }
    }
});

// The bot's top-level comments on a post that match (used for comments whose ID isn't tracked in Redis)
async function findBotComments(
    reddit: RedditAPIClient,
    postId: string,
    appUsername: string,
    matches: (comment: Comment) => boolean,
    sort: "old" | "new" = "old",
): Promise<Comment[]> {
    const comments = await withRetry("getComments", () => reddit.getComments({ postId: postId as `t3_${string}`, limit: 100, sort }).all());
    return comments.filter(c =>
        c.parentId.startsWith("t3_") &&
        c.authorName.toLowerCase() === appUsername &&
        matches(c));
}

// Remember the bot's AI question comment, so it's recognized whatever its text is
async function trackAiQuestion(ctx: Ctx, postId: string, commentId: string): Promise<void> {
    const expiration = new Date(Date.now() + TRACKING_TTL_MS);
    try {
        await ctx.redis.set(aiQuestionKey(commentId), "pending", { expiration });
        await ctx.redis.set(postQuestionKey(postId), commentId, { expiration });
    } catch (e) {
        console.error(`[REDIS ERROR] Failed to track AI question ${commentId} on ${postId}:`, e);
    }
}

// Mark the AI question as handled (answered, expired or withdrawn), so a later reply does nothing
async function closeAiQuestion(ctx: Ctx, commentId: string): Promise<void> {
    try {
        await ctx.redis.set(aiQuestionKey(commentId), "done", { expiration: new Date(Date.now() + TRACKING_TTL_MS) });
    } catch (e) {
        console.error(`[REDIS ERROR] Failed to close AI question ${commentId}:`, e);
    }
}

// Is this the bot's AI question, still waiting for OP's answer? (The caller checks that the bot wrote it.)
async function isPendingAiQuestion(ctx: Ctx, comment: Comment): Promise<boolean> {
    const state = await ctx.redis.get(aiQuestionKey(comment.id));
    if (state) return state === "pending";
    // Not tracked (Redis failed): recognized by its (unedited) text
    return isSameText(comment.body, (await getSettings(ctx)).texts.aiQuestionAsk);
}

// The post's AI question, if it's still waiting for OP's answer
async function getPendingAiQuestions(ctx: Ctx, postId: string, appUsername: string): Promise<Comment[]> {
    const commentId = await ctx.redis.get(postQuestionKey(postId));
    const candidates = commentId
        ? [await withRetry("getCommentById", () => ctx.reddit.getCommentById(commentId))]
        : await findBotComments(ctx.reddit, postId, appUsername, () => true);
    const pending: Comment[] = [];
    for (const comment of candidates) {
        if (await isPendingAiQuestion(ctx, comment)) pending.push(comment);
    }
    return pending;
}

// The bot's "waiting for manual review" notice(s) on a post
async function getReviewNotices(ctx: Ctx, postId: string, appUsername: string): Promise<Comment[]> {
    const commentId = await ctx.redis.get(reviewNoticeKey(postId));
    if (commentId) return [await withRetry("getCommentById", () => ctx.reddit.getCommentById(commentId))];
    const { texts } = await getSettings(ctx);
    return findBotComments(ctx.reddit, postId, appUsername,
        c => isSameText(c.body, texts.reviewPendingMsg));
}

async function deleteReviewNotices(ctx: Ctx, postId: string, appUsername: string, reason: string): Promise<void> {
    try {
        for (const notice of await getReviewNotices(ctx, postId, appUsername)) {
            await withRetry("notice.delete", () => notice.delete());
            console.log(`[REVIEW NOTICE REMOVED] Post ${postId}: ${reason}; deleted notice ${notice.id}.`);
        }
    } catch (e) {
        console.error(`[ERROR] Failed to delete the review notice on ${postId}:`, e);
    }
    await ctx.redis.del(reviewNoticeKey(postId));
}

// Tell OP that the post is waiting in the mod queue (posted once per post). Deleted again by the
// ModAction trigger as soon as the post gets approved.
async function postReviewPendingNotice(ctx: Ctx, post: Post, appUsername: string): Promise<void> {
    try {
        if ((await getReviewNotices(ctx, post.id, appUsername)).length > 0) return;
        const { texts } = await getSettings(ctx);
        const notice = await submitCommentOnce(ctx, post.id, texts.reviewPendingMsg);
        await bestEffort("track notice", () => ctx.redis.set(reviewNoticeKey(post.id), notice.id, { expiration: new Date(Date.now() + TRACKING_TTL_MS) }));
        await bestEffort("notice.distinguish", () => notice.distinguish(false));
        await bestEffort("notice.lock", () => notice.lock());
        await bestEffort("notice.approve", () => notice.approve()); // Keep it out of the mod queue
        console.log(`[REVIEW NOTICE] Told OP that post ${post.id} is waiting for manual review.`);
    } catch (e) {
        console.error(`[ERROR] Failed to post the review notice on ${post.id}:`, e);
    }
}

// Process OP's answer to the bot's AI question: approve the post (unless filtered / removed by someone else),
// mark the question as answered, and lock both comments. Used by the CommentSubmit trigger and as a fallback
// by the timeout job (e.g. when processing the reply failed because of a Reddit API error).
async function handleOpAnswer(
    ctx: Ctx,
    post: Post,
    botComment: Comment,
    opReply: Comment,
    appUsername: string,
    replyFlaggedSpam = false,
): Promise<void> {
    console.log(`[MATCH FOUND] OP replied (${opReply.id}) to the bot's AI question on post ${post.id}. Post status: removed=${post.isRemoved()}, spam=${post.isSpam()}, removedBy=${post.removedBy ?? "none"}, category=${post.removedByCategory ?? "none"}, approved=${post.isApproved()}. Reply status: removed=${opReply.isRemoved()}, spam=${opReply.isSpam()}.`);

    // SAFEGUARD: If OP's reply itself was caught by Reddit's spam filters or AutoModerator,
    // don't approve anything. Leave the reply and the post removed for manual review.
    if (opReply.isSpam() || opReply.isRemoved() || replyFlaggedSpam) {
        console.log(`[NOT APPROVED] OP's reply ${opReply.id} was filtered/removed. Leaving post ${post.id} and the reply for manual review.`);
        await postReviewPendingNotice(ctx, post, appUsername);
        return;
    }

    // SAFEGUARD: Only approve if the removal category is 'moderator' (which includes our bot).
    // If it is 'reddit' (spam/reputation) or 'automod_filtered', leave it in the mod queue.
    // Also don't undo a removal made by a human moderator or AutoModerator.
    const removedByOtherMod = post.isRemoved() && typeof post.removedBy === "string" && post.removedBy !== "" && post.removedBy.toLowerCase() !== appUsername;
    if (post.isSpam() || (post.removedByCategory && post.removedByCategory !== 'moderator')) {
        console.log(`[NOT APPROVED] Post ${post.id} was caught by Reddit's filters (spam: ${post.isSpam()}, Category: ${post.removedByCategory}, removedBy: ${post.removedBy ?? "none"}). Leaving it for manual review.`);
        await postReviewPendingNotice(ctx, post, appUsername);
    } else if (removedByOtherMod) {
        console.log(`[NOT APPROVED] Post ${post.id} was removed by u/${post.removedBy}, not the bot. Leaving it for manual review.`);
    } else {
        // Safe to approve
        await withRetry("post.approve", () => post.approve());
        console.log(`[POST APPROVED] Post ${post.id} successfully approved.`);
        await scheduleApprovalCheck(ctx, post.id);
    }

    // Update and lock the bot's comment. A plain "No AI" answer is summarized in the bot's comment and the reply
    // itself is hidden (removed), so readers don't have to expand the replies to find out that no AI was used.
    const noAi = isNoAiAnswer(opReply.body);
    const { texts } = await getSettings(ctx);
    await withRetry("botComment.edit", () => botComment.edit({ text: noAi ? texts.aiQuestionNoAi : texts.aiQuestionAnswered }));
    await closeAiQuestion(ctx, botComment.id);
    await bestEffort("botComment.lock", () => botComment.lock());
    await bestEffort("botComment.approve", () => botComment.approve());
    console.log(`[COMMENT LOCKED] Bot comment updated (${noAi ? "no AI" : "AI explanation"}) and locked.`);

    await bestEffort("opReply.lock", () => opReply.lock());
    if (noAi) {
        await bestEffort("opReply.remove", () => opReply.remove());
        console.log(`[OP REPLY HIDDEN] OP's "No AI" reply was locked and removed.`);
    } else {
        await bestEffort("opReply.approve", () => opReply.approve());
        console.log(`[OP REPLY LOCKED] OP's reply to the bot was locked.`);
    }
}

// When OP answers within seconds, Reddit can apply the bot's earlier "remove" after its "approve", leaving the post
// removed (seen on 1yjwegm). So a couple of minutes after approving, check that the approval stuck.
async function scheduleApprovalCheck(ctx: Ctx, postId: string): Promise<void> {
    try {
        await ctx.redis.set(reapproveKey(postId), "1", { expiration: new Date(Date.now() + 60 * 60 * 1000) });
        await ctx.scheduler.runJob({
            name: 'verify_approval',
            data: { postId },
            runAt: new Date(Date.now() + VERIFY_APPROVAL_DELAY_MS),
        });
    } catch (e) {
        console.error(`[ERROR] Failed to schedule verify_approval for ${postId}:`, e);
    }
}

Devvit.addSchedulerJob({
    name: 'verify_approval',
    onRun: async (event, context) => {
        const postId = event.data!.postId as string;
        try {
            // Cleared by a rule removal in the meantime (e.g. after an edit): leave the post removed
            if (!(await context.redis.get(reapproveKey(postId)))) return;
            await context.redis.del(reapproveKey(postId));

            const post = await withRetry("getPostById", () => context.reddit.getPostById(postId));
            const appUser = await withRetry("getAppUser", () => context.reddit.getAppUser());
            const removedByBot = post.isRemoved() && (post.removedBy ?? "").toLowerCase() === appUser.username.toLowerCase();
            if (!removedByBot) {
                console.log(`[APPROVAL OK] Post ${postId} is still approved (removed: ${post.isRemoved()}, removedBy: ${post.removedBy ?? "none"}, category: ${post.removedByCategory ?? "none"}).`);
                return;
            }
            await withRetry("post.approve", () => post.approve());
            console.log(`[RE-APPROVED] Post ${postId} was removed by the bot after its approval (remove/approve race). Approved it again.`);
        } catch (error) {
            console.error(`[ERROR] in verify_approval for ${postId}:`, error);
        }
    }
});

// Runs the configured number of hours after the AI question was asked. Removes the post for good if OP never answered.
Devvit.addSchedulerJob({
    name: 'ai_answer_timeout',
    onRun: async (event, context) => {
        try {
            const postId = event.data!.postId as string;
            const commentId = event.data!.commentId as string;
            const post = await withRetry("getPostById", () => context.reddit.getPostById(postId));

            // The question may have been asked before the post was exempt (or before the bot knew about exempt posts)
            const config = await getSettings(context);
            const exempt = getExemption(post, config);
            if (exempt) {
                console.log(`[TIMEOUT] Post ${post.id} is exempt: ${exempt}. Not interacting.`);
                return;
            }

            const botComment = await withRetry("getCommentById", () => context.reddit.getCommentById(commentId));

            // Already answered, expired or withdrawn
            if (!(await isPendingAiQuestion(context, botComment))) {
                console.log(`[TIMEOUT] Post ${post.id}: AI question was already handled. Nothing to do.`);
                return;
            }

            const appUser = await withRetry("getAppUser", () => context.reddit.getAppUser());
            const appUsername = appUser.username.toLowerCase();

            // OP replied, but the reply was never processed (e.g. Reddit API error) or is waiting for manual review
            const replies = await withRetry("botComment.replies", () => botComment.replies.all());
            const opReply = replies.find(reply => reply.authorId === post.authorId);
            if (opReply) {
                console.log(`[TIMEOUT] Post ${post.id}: OP did reply (${opReply.id}) but it wasn't processed yet. Processing it now instead of removing.`);
                await handleOpAnswer(context, post, botComment, opReply, appUsername);
                return;
            }

            // Leave the post alone if someone else already dealt with it
            const isFiltered = FILTER_REMOVAL_CATEGORIES.includes(post.removedByCategory ?? "");
            const removedByOtherMod = post.isRemoved() && !isFiltered && typeof post.removedBy === "string" && post.removedBy !== "" && post.removedBy.toLowerCase() !== appUsername;
            if (!post.isRemoved() && !post.removedByCategory) {
                console.log(`[TIMEOUT] Post ${post.id} is no longer removed (approved by a moderator?). Not removing.`);
                return;
            }
            if (post.removedByCategory === "deleted" || post.removedByCategory === "author" || removedByOtherMod) {
                console.log(`[TIMEOUT] Post ${post.id} was deleted or removed by someone else (Category: ${post.removedByCategory}, removedBy: ${post.removedBy ?? "none"}). Not interacting.`);
                return;
            }

            // Filtered posts were never removed by the bot. Remove them now (this also takes them out of the mod queue).
            if (isFiltered) {
                await withRetry("post.remove", () => post.remove());
            }

            const texts = config.texts;
            const hours = typeof event.data?.hours === "number" ? event.data.hours : config.aiAnswerTimeoutHours;

            // Expire the question so a late reply can't approve the post
            await closeAiQuestion(context, botComment.id);
            await bestEffort("botComment.edit", () => botComment.edit({ text: texts.aiQuestionExpired }));
            await bestEffort("botComment.lock", () => botComment.lock());
            // Approve so the edited comment doesn't show up in (or is cleared from) the mod queue
            await bestEffort("botComment.approve", () => botComment.approve());
            await leaveRemovalNote(context, post, config.reasons.reasonNoAnswer, `No answer to AI question within ${hours}h`);

            // New comment (instead of an edit) so OP gets notified
            const comment = await submitCommentOnce(context, post.id, texts.aiNoAnswerMsg);
            await bestEffort("comment.distinguish", () => comment.distinguish(true));
            await bestEffort("comment.lock", () => comment.lock());
            await bestEffort("comment.approve", () => comment.approve()); // Keep it out of the mod queue

            console.log(`[POST REMOVED] Post ${post.id} removed: AI question not answered within ${hours}h.`);
        } catch (error) {
            console.error(`[ERROR] in ai_answer_timeout:`, error);
        }
    }
});

// Was this post/comment taken down by Reddit ("[ Removed by Reddit ]")?
function isRemovedByReddit(item: Post | Comment): boolean {
    const category = "removedByCategory" in item ? item.removedByCategory : undefined;
    if (REDDIT_TAKEDOWN_CATEGORIES.includes(category ?? "")) return true;
    return /^\[\s*removed by reddit\s*\]$/i.test((item.body ?? "").trim());
}

// Runs every 15 minutes: re-reads the mod queue and removes everything Reddit already took down,
// so "[ Removed by Reddit ]" items don't sit in the queue
Devvit.addSchedulerJob({
    name: 'queue_cleanup',
    onRun: async (_event, context) => {
        try {
            if (!(await getSettings(context)).enabled.enableQueueCleanup) return;
            const subreddit = await withRetry("getCurrentSubreddit", () => context.reddit.getCurrentSubreddit());
            const queue = await withRetry("getModQueue", () => subreddit.getModQueue({ type: "all", limit: 100 }).all());
            for (const item of queue.filter(isRemovedByReddit)) {
                try {
                    await withRetry("queueItem.remove", () => item.remove());
                    const category = "removedByCategory" in item ? item.removedByCategory : undefined;
                    console.log(`[QUEUE CLEANUP] Removed ${item.id} from the mod queue: removed by Reddit (Category: ${category ?? "none"}).`);
                } catch (e) {
                    console.error(`[ERROR] Failed to remove ${item.id} (removed by Reddit) from the mod queue:`, e);
                }
            }
        } catch (error) {
            console.error(`[ERROR] in queue_cleanup:`, error);
        }
    }
});

// (Re)start the queue_cleanup cron job whenever the app is installed or upgraded
async function scheduleQueueCleanup(context: { scheduler: Devvit.Context["scheduler"] }): Promise<void> {
    try {
        for (const job of await context.scheduler.listJobs()) {
            if (job.name === "queue_cleanup") await context.scheduler.cancelJob(job.id);
        }
        await context.scheduler.runJob({ name: "queue_cleanup", cron: QUEUE_CLEANUP_CRON });
        console.log(`[QUEUE CLEANUP] Scheduled (${QUEUE_CLEANUP_CRON}).`);
    } catch (e) {
        console.error(`[ERROR] Failed to schedule queue_cleanup:`, e);
    }
}
Devvit.addTrigger({ event: "AppInstall", onEvent: async (_event, context) => scheduleQueueCleanup(context) });
Devvit.addTrigger({ event: "AppUpgrade", onEvent: async (_event, context) => scheduleQueueCleanup(context) });

// 2. TRIGGER: When a new post is submitted
Devvit.addTrigger({
    event: "PostSubmit",
    async onEvent(event, context) {
        const postV2 = event.post;
        if (!postV2) return;

        try {
            // Decided here because only the event knows the author's account type. The value is logged to find out
            // whether Reddit really fills it in; if it doesn't, the exempt accounts in the settings still work.
            const { name: authorName, accountType } = event.author ?? {};
            console.log(`[NEW POST] ${postV2.id} by u/${authorName ?? "unknown"}, account type: ${JSON.stringify(accountType)}.`);
            const exempt = exemptionReason({ authorName, accountType }, await getSettings(context));
            if (exempt) {
                console.log(`[SKIPPED] Post ${postV2.id} is exempt: ${exempt}.`);
                await context.redis.set(appPostKey(postV2.id), "1", { expiration: new Date(Date.now() + 2 * FLAIR_CHECK_MAX_AGE_MS) });
                return;
            }

            console.log(`[SCHEDULING] Sending post ${postV2.id} to background queue. Waiting 5 seconds...`);
            
            // This schedules the background job to run 5 seconds from right now.
            await context.scheduler.runJob({
                name: 'delayed_post_check',
                data: { postId: postV2.id },
                runAt: new Date(Date.now() + 5000) 
            });

        } catch (error) {
            console.error(`[ERROR] Failed to schedule job for ${postV2.id}:`, error);
        }
    }
});

// 3. TRIGGER: When a new comment is submitted
Devvit.addTrigger({
    event: "CommentSubmit",
    async onEvent(event, context) {
        const commentEvent = event.comment;
        if (!commentEvent) return;

        // Cheap pre-filters using the event payload, so we don't make API calls for every comment in the sub.
        // Only replies to other comments (parent ID starts with "t1_") can be answers to the bot's question.
        if (!commentEvent.parentId?.startsWith("t1_")) return;
        // Only the Original Poster (OP) can answer the question.
        // (IDs are normalized because the event payload may or may not include the "t2_" prefix.)
        const stripT2 = (id: string) => id.replace(/^t2_/, "");
        if (event.author?.id && event.post?.authorId && stripT2(event.author.id) !== stripT2(event.post.authorId)) return;

        try {
            const fullComment = await withRetry("getCommentById", () => context.reddit.getCommentById(commentEvent.id));
            const post = await withRetry("getPostById", () => context.reddit.getPostById(fullComment.postId));

            // Check if the person commenting is the Original Poster (OP)
            if (fullComment.authorId === post.authorId) {

                // Check if the OP is replying to a comment (parent ID starts with "t1_")
                if (fullComment.parentId.startsWith("t1_")) {
                    const parentComment = await withRetry("getCommentById(parent)", () => context.reddit.getCommentById(fullComment.parentId));

                    // SECURITY: Only the bot's own AI question counts. Otherwise OP could post a comment
                    // containing the question text and reply to it to self-approve.
                    const appUser = await withRetry("getAppUser", () => context.reddit.getAppUser());
                    const appUsername = appUser.username.toLowerCase();
                    if (parentComment.authorName.toLowerCase() === appUsername && await isPendingAiQuestion(context, parentComment)) {
                        await handleOpAnswer(context, post, parentComment, fullComment, appUsername, commentEvent.spam);
                    }
                }
            }
        } catch (error) {
            console.error(`[ERROR] Failed to process CommentSubmit for ${commentEvent.id}:`, error);
        }
    }
});

// Run the rule checks again after an edit or a flair change. Returns true if the post is still up (or still waiting for
// OP's answer or in the mod queue) afterwards. The caller checks that the post isn't exempt.
async function recheckPost(ctx: Ctx, config: AppSettings, post: Post, cause: CheckCause): Promise<boolean> {
    const appUser = await withRetry("getAppUser", () => ctx.reddit.getAppUser());
    const appUsername = appUser.username.toLowerCase();

    // Leave posts alone that were deleted, removed by Reddit admins, or removed by a human moderator
    const isFiltered = FILTER_REMOVAL_CATEGORIES.includes(post.removedByCategory ?? "");
    if (["deleted", "author", ...REDDIT_TAKEDOWN_CATEGORIES].includes(post.removedByCategory ?? "")) return false;
    const removedByBot = post.isRemoved() && (post.removedBy ?? "").toLowerCase() === appUsername;
    if (post.isRemoved() && !isFiltered && !removedByBot) {
        console.log(`[RECHECK SKIPPED] Post ${post.id} was removed by u/${post.removedBy ?? "unknown"}. Not interacting.`);
        return false;
    }

    // Removed by the bot: only re-check while it's waiting for the AI answer (not after a rule removal or timeout)
    const aiQuestions = await getPendingAiQuestions(ctx, post.id, appUsername);
    if (removedByBot && aiQuestions.length === 0) return false;

    if (!(await runRuleChecks(ctx, config, post, cause))) return true;

    // The post is gone for good now: answering the AI question must no longer approve it
    for (const question of aiQuestions) {
        await closeAiQuestion(ctx, question.id);
        await bestEffort("aiQuestion.edit", () => question.edit({ text: config.texts.aiQuestionWithdrawn }));
        await bestEffort("aiQuestion.lock", () => question.lock());
        await bestEffort("aiQuestion.approve", () => question.approve());
    }
    await deleteReviewNotices(ctx, post.id, appUsername, "removed for breaking a rule");
    return false;
}

// Check an edit from the post's first minute later. Only the first edit schedules the job: it compares the original
// body with the body at that time, so it covers all edits until then.
async function scheduleEarlyEditCheck(ctx: Ctx, post: Post, previousBody: string): Promise<void> {
    await ctx.redis.set(earlyEditKey(post.id), JSON.stringify(previousBody), { nx: true, expiration: new Date(Date.now() + 10 * 60 * 1000) });
    try {
        await ctx.scheduler.runJob({
            name: 'early_edit_check',
            data: { postId: post.id },
            runAt: new Date(post.createdAt.getTime() + EARLY_EDIT_MS + 5000),
        });
        console.log(`[EARLY EDIT] Post ${post.id} was edited in its first minute. Checking it again after that.`);
    } catch (e) {
        await ctx.redis.del(earlyEditKey(post.id)); // so the next edit is checked
        throw e;
    }
}

Devvit.addSchedulerJob({
    name: 'early_edit_check',
    onRun: async (event, context) => {
        const postId = event.data!.postId as string;
        try {
            const saved = await context.redis.get(earlyEditKey(postId));
            if (!saved) return;
            // Deleted before the post is loaded: edits from now on are checked by the trigger again
            await context.redis.del(earlyEditKey(postId));

            const previousBody = JSON.parse(saved) as string;
            const post = await withRetry("getPostById", () => context.reddit.getPostById(postId));
            if ((post.body ?? "") === previousBody) return;
            const config = await getSettings(context);
            if (!config.enabled.enableEditRechecks) return;
            // Posts by apps never get here (see PostUpdate), but the flair may be new
            const exempt = getExemption(post, config);
            if (exempt) {
                console.log(`[EDIT SKIPPED] Post ${post.id} is exempt: ${exempt}.`);
                return;
            }
            await recheckPost(context, config, post, { kind: "edit", previousBody });
        } catch (error) {
            console.error(`[ERROR] in early_edit_check for ${postId}:`, error);
        }
    }
});

// 4. TRIGGER: When a post is edited, run the formatting check again
Devvit.addTrigger({
    event: "PostUpdate",
    async onEvent(event, context) {
        const postId = event.post?.id;
        if (!postId) return;

        try {
            const post = await withRetry("getPostById", () => context.reddit.getPostById(postId));
            // Only body edits matter (title and links can't be edited)
            if ((post.body ?? "") === (event.previousBody ?? "")) return;
            const config = await getSettings(context);
            if (!config.enabled.enableEditRechecks) return;
            const accountType = event.author?.accountType;
            const exempt = getExemption(post, config, accountType);
            if (exempt) {
                console.log(`[EDIT SKIPPED] Post ${post.id} is exempt: ${exempt} (account type: ${JSON.stringify(accountType)}).`);
                return;
            }

            // An early edit is still waiting for its check, which will cover this edit too
            if (await context.redis.get(earlyEditKey(post.id))) return;
            const previousBody = event.previousBody ?? "";
            if (Date.now() - post.createdAt.getTime() < EARLY_EDIT_MS) {
                await scheduleEarlyEditCheck(context, post, previousBody);
                return;
            }
            await recheckPost(context, config, post, { kind: "edit", previousBody });
        } catch (error) {
            console.error(`[ERROR] Failed to process PostUpdate for ${postId}:`, error);
        }
    }
});

// 5. TRIGGER: When a post's flair changes, check it again. Otherwise the day rule and the AI question could be skipped
// by posting without a flair and adding it afterwards.
Devvit.addTrigger({
    event: "PostFlairUpdate",
    async onEvent(event, context) {
        const postId = event.post?.id;
        if (!postId) return;

        try {
            const post = await withRetry("getPostById", () => context.reddit.getPostById(postId));
            const createdAt = post.createdAt.getTime();
            if (Date.now() - createdAt > FLAIR_CHECK_MAX_AGE_MS) return;
            if (await context.redis.get(appPostKey(postId))) return;
            // Only one job at a time. It loads the post again, so it covers all flair changes until then.
            if (await context.redis.get(flairCheckKey(postId))) return;
            await context.redis.set(flairCheckKey(postId), "1", { expiration: new Date(Date.now() + 10 * 60 * 1000) });
            try {
                await context.scheduler.runJob({
                    name: 'flair_check',
                    data: { postId },
                    runAt: new Date(Math.max(createdAt + FLAIR_CHECK_MIN_AGE_MS, Date.now() + 5000)),
                });
            } catch (e) {
                await context.redis.del(flairCheckKey(postId)); // so the next flair change is checked
                throw e;
            }
        } catch (error) {
            console.error(`[ERROR] Failed to process PostFlairUpdate for ${postId}:`, error);
        }
    }
});

Devvit.addSchedulerJob({
    name: 'flair_check',
    onRun: async (event, context) => {
        const postId = event.data!.postId as string;
        try {
            // Deleted before the post is loaded: flair changes from now on schedule a new job
            await context.redis.del(flairCheckKey(postId));

            const post = await withRetry("getPostById", () => context.reddit.getPostById(postId));
            const config = await getSettings(context);
            const exempt = getExemption(post, config);
            if (exempt) {
                console.log(`[FLAIR CHECK SKIPPED] Post ${postId} is exempt: ${exempt}.`);
                return;
            }
            // Approved, but not by the bot (it only approves posts it has asked): a moderator wants this post up
            if (post.isApproved() && !(await context.redis.get(postQuestionKey(postId)))) {
                console.log(`[FLAIR CHECK SKIPPED] Post ${postId} was approved by a moderator.`);
                return;
            }
            if (!(await recheckPost(context, config, post, { kind: "flair" }))) return;
            await askAiQuestion(context, config, post, FILTER_REMOVAL_CATEGORIES.includes(post.removedByCategory ?? ""));
        } catch (error) {
            console.error(`[ERROR] in flair_check for ${postId}:`, error);
        }
    }
});

// 6. TRIGGER: When a post gets approved, delete the bot's "waiting for manual review" notice
Devvit.addTrigger({
    event: "ModAction",
    async onEvent(event, context) {
        if (event.action !== "approvelink") return;
        const postId = event.targetPost?.id;
        if (!postId) return;

        try {
            const appUser = await withRetry("getAppUser", () => context.reddit.getAppUser());
            await deleteReviewNotices(context, postId, appUser.username.toLowerCase(), `approved by u/${event.moderator?.name ?? "unknown"}`);
        } catch (error) {
            console.error(`[ERROR] Failed to process ModAction for ${postId}:`, error);
        }
    }
});

export default Devvit;