// Matching post flairs against the names and template IDs that mods enter in the settings.
// Pure functions without imports, so they can be tested without Reddit (see test/flair.test.ts).

export interface FlairFacts {
    text?: string | undefined;
    templateId?: string | undefined;
}

// "Ext. Tools" -> "ext tools", ":arch: RICE" -> "rice", "Plugins/Ext Tools" -> "plugins ext tools"
export function normalizeFlair(flair: string): string {
    return flair
        .toLowerCase()
        .replace(/:[a-z0-9_+-]+:/g, " ")      // Reddit emoji, like ":arch:"
        .replace(/[‘’']/g, "")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
}

// The first entry of `wanted` that matches the flair, or undefined. An entry is a template ID or a name. A name matches
// as whole words anywhere in the flair, so "plugins" matches "Plugins & Tools", but "rice" doesn't match "Price".
export function matchingFlair(flair: FlairFacts, wanted: string[]): string | undefined {
    const text = ` ${normalizeFlair(flair.text ?? "")} `;
    const templateId = (flair.templateId ?? "").trim().toLowerCase();
    return wanted.find(entry => {
        if (templateId !== "" && entry.trim().toLowerCase() === templateId) return true;
        const name = normalizeFlair(entry);
        return name !== "" && text.includes(` ${name} `);
    });
}
