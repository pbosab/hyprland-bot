# hyprland-bot

Moderation bot for r/hyprland, built on Reddit's [Devvit](https://developers.reddit.com) platform.

## What it does

- **AI question**: new posts with the "RICE", "PLUGINS & TOOLS" or "EXT TOOLS" flair are removed until OP replies to the bot's
  comment saying how AI was used (or "No AI"). The post is then approved automatically. Without a reply within 3 hours
  it stays removed.
- **Day rule**: posts with one chosen flair are only allowed on one chosen weekday. Off until a flair is set.
- **Broken formatting**: posts with literal `**bold**` (and `## headings`) from unrendered Markdown are removed.

New posts are checked after 5 seconds. Edits get the formatting check again, and flair changes in a post's first 24
hours get the day rule and the AI question. Posts by AutoModerator and other apps are left alone, and posts held by
Reddit's or AutoModerator's filters are never approved by the bot.

Flairs, day, time limit, messages, removal reasons and an on/off switch for each check are in the app's settings:
developers.reddit.com → r/hyprland → hyprland-bot → Settings. No new release needed.

## Development

    npm install
    npm run type-check
    npm test

    npx devvit login
    npx devvit upload                       # create the app / upload a new version
    npx devvit playtest <your-test-sub>     # try it out live
    npx devvit publish                      # send it to Reddit for review (unlisted); needed for subs with 200+ members
    npx devvit install hyprland             # install it on r/hyprland

## Credits

Based on [Asimov's Auditor](https://github.com/finnkuhn/asimovs-auditor) (BSD-3-Clause) by u/FnnKnn for r/selfhosted,
which is based on the tja-tja bot by u/Sajeg.
