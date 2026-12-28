// The app's settings: which checks run, their limits, the removal reasons, and every message the bot posts.
// Mods can change them in the app's settings for the subreddit
// (developers.reddit.com → r/hyprland → hyprland-bot → Settings) without a new release.
// The values here are the defaults, used for settings that were never saved (and for empty messages).
//
// Placeholders in messages: "{hours}" = how long OP has to answer the AI question, "{day}" = the day of the day rule,
// "{flair}" = the post's flair (day rule message only, filled in by main.ts).

import type { SettingsFormField } from "@devvit/public-api";
import { WEEKDAYS, isWeekday, type Weekday } from "./weekday";

export const TEXT_DEFAULTS = {
    aiQuestionAsk: `Thanks for posting to r/hyprland. Your post has been temporarily removed until you reply to this comment. If AI was used to create the project, plugin or config you're sharing, or to write this post, please reply here explaining how. Otherwise, please reply "No AI". Once you reply, your post will be approved automatically. If you don't reply within {hours} hours, your post will stay removed.`,
    aiQuestionAnswered: "OP has replied below about whether and how AI was used in this post/project.",
    aiQuestionNoAi: "OP stated that no AI was used for this post/project.",
    aiQuestionExpired: "This question wasn't answered within {hours} hours.",
    aiNoAnswerMsg: "Thanks for posting to r/hyprland. Your post has been removed because you didn't reply to the bot's question about AI use within {hours} hours. You're welcome to post it again as long as it complies with all of our rules. Just make sure to reply to the bot's question when you do.",
    aiQuestionWithdrawn: "This question no longer applies because the post was removed for breaking a rule.",
    reviewPendingMsg: "Thanks for your reply! Your post (or your reply) was caught by Reddit's filters, so it can't be approved automatically. It is now in the mod queue and will be reviewed by a moderator in due course. This can take a while, so please don't repost it in the meantime. This comment will be removed once your post has been approved.",
    lowEffortFormattingMsg: `Thanks for posting to r/hyprland. Your post has been removed as low effort because its formatting is broken: it contains Markdown that wasn't rendered, so things like \`**bold**\` or \`## Heading\` show up as literal asterisks and hashes. This usually happens when AI-generated text is pasted into the default Rich Text editor.

You're welcome to post it again (as long as it complies with all of our rules) after fixing the formatting. Either:

* click **Markdown Editor** when creating your post and paste your text there, so the Markdown is rendered, or
* stay in the Rich Text editor, remove the \`*\` and \`#\` characters, and use the editor's formatting buttons instead.

Configs and logs belong in a code block. Please check the preview before posting. See Reddit's [Formatting Guide](https://support.reddithelp.com/hc/en-us/articles/360043033952-Formatting-Guide) for more information.`,
    dayRuleMsg: `Thanks for posting to r/hyprland. Your post has been removed because posts with the "{flair}" flair are only allowed on {day}s. You're welcome to post it again on a {day}.`,
};

export type TextKey = keyof typeof TEXT_DEFAULTS;
export type Texts = Record<TextKey, string>;

// Switches for each check
export const SWITCH_DEFAULTS = {
    enableAiQuestion: true,
    enableDayRule: true, // does nothing until a flair is set
    enableFormattingCheck: true,
    enableEditRechecks: true,
    enableQueueCleanup: false,
};
export type SwitchKey = keyof typeof SWITCH_DEFAULTS;

export const LIMIT_DEFAULTS = {
    aiAnswerTimeoutHours: 3,
};

export const FLAIR_DEFAULTS = {
    aiQuestionFlairs: "RICE, PLUGINS & TOOLS, EXT TOOLS", // comma-separated
    dayRuleFlair: "",
};
export const DAY_RULE_DAY_DEFAULT: Weekday = "Wednesday";

// Posts the bot leaves alone completely (see exempt.ts). Comma-separated lists.
export const EXEMPT_DEFAULTS = {
    exemptUsernames: "",
    exemptFlairs: "",
};

// Removal reason IDs (from https://developers.reddit.com/apps/removalreasonids). Empty = a normal mod note.
export const REASON_DEFAULTS = {
    reasonDayRule: "",
    reasonLowEffort: "",
    reasonNoAnswer: "",
};
export type ReasonKey = keyof typeof REASON_DEFAULTS;

export interface AppSettings {
    enabled: Record<SwitchKey, boolean>;
    aiAnswerTimeoutHours: number;
    aiQuestionFlairs: string[]; // names or template IDs
    dayRuleFlair: string;       // name or template ID, "" = no day rule
    dayRuleDay: Weekday;
    exemptUsernames: string[];
    exemptFlairs: string[]; // names or template IDs
    reasons: Record<ReasonKey, string>;
    texts: Texts;
}

const HOURS_HINT = " {hours} is replaced with the answer time limit.";
const FLAIR_HINT = " Names match as whole words, ignoring case: \"plugins\" also matches \"Plugins & Tools\".";

function textField(name: TextKey, label: string, helpText: string): SettingsFormField {
    return {
        type: "paragraph",
        name,
        label,
        helpText,
        defaultValue: TEXT_DEFAULTS[name],
        onValidate: ({ value }) => (value ?? "").trim() === "" ? "This message can't be empty." : undefined,
    };
}

function switchField(name: SwitchKey, label: string, helpText: string): SettingsFormField {
    return { type: "boolean", name, label, helpText, defaultValue: SWITCH_DEFAULTS[name] };
}

function numberField(name: keyof typeof LIMIT_DEFAULTS, label: string, helpText: string, min: number, max: number): SettingsFormField {
    return {
        type: "number",
        name,
        label,
        helpText,
        defaultValue: LIMIT_DEFAULTS[name],
        onValidate: ({ value }) =>
            value === undefined || !Number.isFinite(value) || value < min || value > max ? `Enter a number from ${min} to ${max}.` : undefined,
    };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function reasonField(name: ReasonKey, label: string): SettingsFormField {
    return {
        type: "string",
        name,
        label,
        helpText: "Removal reason ID (see developers.reddit.com/apps/removalreasonids). If it's empty or doesn't exist in this subreddit, the bot leaves a normal mod note instead.",
        defaultValue: REASON_DEFAULTS[name],
        onValidate: ({ value }) => (value ?? "").trim() === "" || UUID_RE.test((value ?? "").trim()) ? undefined : "This doesn't look like a removal reason ID.",
    };
}

// The settings page, grouped by feature
export const SETTINGS: SettingsFormField[] = [
    {
        type: "group",
        label: "Checks",
        fields: [
            switchField("enableAiQuestion", "Ask the AI question", "Remove new posts with certain flairs until OP explains AI use (or replies \"No AI\")."),
            switchField("enableDayRule", "Day rule", "Remove posts with a certain flair on all days but one."),
            switchField("enableFormattingCheck", "Broken formatting (low effort)", "Remove posts with literal **bold** (and ## headings) from unrendered Markdown."),
            switchField("enableEditRechecks", "Recheck edited posts", "Run the formatting check again when a post is edited."),
            switchField("enableQueueCleanup", "Clear \"Removed by Reddit\" from the queue", "Every 15 minutes, remove items Reddit already took down from the mod queue."),
        ],
    },
    {
        type: "group",
        label: "AI question",
        fields: [
            { type: "string", name: "aiQuestionFlairs", label: "Ask on these post flairs", helpText: "Comma-separated post flair names or template IDs. Posts with any other flair, or none, aren't asked." + FLAIR_HINT, defaultValue: FLAIR_DEFAULTS.aiQuestionFlairs },
            numberField("aiAnswerTimeoutHours", "Time to answer (hours)", "The post stays removed if OP doesn't answer within this time.", 1, 72),
        ],
    },
    {
        type: "group",
        label: "Day rule",
        helpText: "Posts with this flair are only allowed on this day. The day counts for as long as it's that day anywhere on Earth.",
        fields: [
            { type: "string", name: "dayRuleFlair", label: "Post flair", helpText: "One post flair name or template ID. Empty = no day rule." + FLAIR_HINT, defaultValue: FLAIR_DEFAULTS.dayRuleFlair },
            { type: "select", name: "dayRuleDay", label: "Allowed on", options: WEEKDAYS.map(day => ({ label: day, value: day })), multiSelect: false, defaultValue: [DAY_RULE_DAY_DEFAULT] },
        ],
    },
    {
        type: "group",
        label: "Exempt posts",
        helpText: "The bot leaves these posts alone: no checks and no AI question. Posts by AutoModerator and by other apps are always exempt.",
        fields: [
            { type: "string", name: "exemptUsernames", label: "Exempt accounts", helpText: "Comma-separated usernames.", defaultValue: EXEMPT_DEFAULTS.exemptUsernames },
            { type: "string", name: "exemptFlairs", label: "Exempt post flairs", helpText: "Comma-separated post flair names (the whole name) or template IDs. These flairs must be mod-only, or anyone could use them to skip all checks.", defaultValue: EXEMPT_DEFAULTS.exemptFlairs },
        ],
    },
    {
        type: "group",
        label: "Removal reasons",
        fields: [
            reasonField("reasonDayRule", "Day rule"),
            reasonField("reasonLowEffort", "Broken formatting (low effort)"),
            reasonField("reasonNoAnswer", "AI question not answered"),
        ],
    },
    {
        type: "group",
        label: "Messages: AI question",
        fields: [
            textField("aiQuestionAsk", "Question", "Posted (and pinned) on posts with one of the flairs above." + HOURS_HINT),
            textField("aiQuestionAnswered", "After OP explained AI use", "The question is edited to this after OP replies with anything other than \"No AI\"."),
            textField("aiQuestionNoAi", "After OP replied \"No AI\"", "The question is edited to this, and OP's reply is hidden."),
            textField("aiQuestionExpired", "After no answer in time", "The question is edited to this when OP didn't answer in time." + HOURS_HINT),
            textField("aiNoAnswerMsg", "Removal: no answer in time", "New comment telling OP the post was removed because they didn't answer." + HOURS_HINT),
            textField("aiQuestionWithdrawn", "After a rule removal", "The question is edited to this when an edit or a new flair breaks a rule."),
            textField("reviewPendingMsg", "Waiting for manual review", "Posted when Reddit's filters stop the bot from approving the post. Deleted once the post is approved."),
        ],
    },
    {
        type: "group",
        label: "Messages: removals",
        fields: [
            textField("lowEffortFormattingMsg", "Broken formatting (low effort)", "Literal **bold** or ## headings from unrendered Markdown."),
            textField("dayRuleMsg", "Day rule", "Flair used on the wrong day. {flair} is replaced with the post's flair and {day} with the allowed day."),
        ],
    },
];

function list(value: string): string[] {
    return value.split(",").map(item => item.trim()).filter(item => item !== "");
}

// Load all settings, falling back to the defaults for settings that were never saved (and empty messages)
export async function loadSettings(settings: { getAll(): Promise<Record<string, unknown>> }): Promise<AppSettings> {
    let saved: Record<string, unknown> = {};
    try {
        saved = await settings.getAll();
    } catch (e) {
        console.error(`[SETTINGS ERROR] Couldn't load settings, using the defaults:`, e);
    }
    const str = (key: string, fallback: string) => typeof saved[key] === "string" ? (saved[key] as string).trim() : fallback;

    const enabled = {} as Record<SwitchKey, boolean>;
    for (const key of Object.keys(SWITCH_DEFAULTS) as SwitchKey[]) {
        enabled[key] = typeof saved[key] === "boolean" ? saved[key] as boolean : SWITCH_DEFAULTS[key];
    }

    const num = (key: keyof typeof LIMIT_DEFAULTS, min: number, max: number) => {
        const value = Number(saved[key]);
        return saved[key] !== undefined && saved[key] !== "" && Number.isFinite(value) && value >= min && value <= max ? value : LIMIT_DEFAULTS[key];
    };
    const aiAnswerTimeoutHours = num("aiAnswerTimeoutHours", 1, 72);

    // Select fields are saved as a list, even with a single choice
    const savedDay = Array.isArray(saved.dayRuleDay) ? saved.dayRuleDay[0] : saved.dayRuleDay;
    const dayRuleDay = isWeekday(savedDay) ? savedDay : DAY_RULE_DAY_DEFAULT;

    const reasons = {} as Record<ReasonKey, string>;
    for (const key of Object.keys(REASON_DEFAULTS) as ReasonKey[]) {
        reasons[key] = str(key, REASON_DEFAULTS[key]);
    }

    const texts = {} as Texts;
    for (const key of Object.keys(TEXT_DEFAULTS) as TextKey[]) {
        const value = saved[key];
        const text = typeof value === "string" && value.trim() !== "" ? value : TEXT_DEFAULTS[key];
        texts[key] = text.replaceAll("{hours}", String(aiAnswerTimeoutHours)).replaceAll("{day}", dayRuleDay);
    }

    return {
        enabled,
        aiAnswerTimeoutHours,
        aiQuestionFlairs: list(str("aiQuestionFlairs", FLAIR_DEFAULTS.aiQuestionFlairs)),
        dayRuleFlair: str("dayRuleFlair", FLAIR_DEFAULTS.dayRuleFlair),
        dayRuleDay,
        exemptUsernames: list(str("exemptUsernames", EXEMPT_DEFAULTS.exemptUsernames)),
        exemptFlairs: list(str("exemptFlairs", EXEMPT_DEFAULTS.exemptFlairs)),
        reasons,
        texts,
    };
}
