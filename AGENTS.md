<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# Source of truth

The project docs are the source of truth for product facts. If this file contradicts the current docs, the docs win — update this file.

# Current product facts

- **Likes are hearts.** The old 👌 "three-finger like" is retired; don't reintroduce it.
- **Bookmarks are always private.** There is no public/private toggle and no bookmark notifications.
- **Four categories are live:** Books, Movies & TV, Music, Podcasts. Restaurants is paused — keep the code/types but don't surface it in new UI.
- **Palette:** the light linen theme in `src/app/lib/theme.ts` is the only palette. Pull colors from there, not from ad-hoc hex values.
