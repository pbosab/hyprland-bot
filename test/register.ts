// Lets the tests load src/ in Node: adds ".ts" to relative imports (Devvit's bundler does that when publishing), and
// swaps the Devvit library for a stand-in that only remembers the registered handlers.
import { registerHooks } from "node:module";

const DEVVIT_STUB = `
export const triggers = {}, jobs = {};
export const Devvit = {
    configure() {}, addSettings() {},
    addTrigger(t) { triggers[t.event] = t.onEvent; },
    addSchedulerJob(j) { jobs[j.name] = j.onRun; },
};`;

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === "@devvit/public-api") return { url: "data:text/javascript," + encodeURIComponent(DEVVIT_STUB), shortCircuit: true };
        if (/^\.\.?\//.test(specifier) && !/\.[cm]?[jt]s$/.test(specifier)) return nextResolve(specifier + ".ts", context);
        return nextResolve(specifier, context);
    },
});
