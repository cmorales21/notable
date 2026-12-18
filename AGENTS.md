<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# Source of truth

The project docs are the source of truth for product facts. If this file contradicts the current docs, the docs win — update this file.

# Current product facts

- **Likes are hearts.** The old 👌 "three-finger like" is retired; don't reintroduce it.
- **Bookmarks are always private.** There is no public/private toggle and no bookmark notifications.
- **Five categories are live:** Books, Movies & TV, Music, Restaurants, Podcasts. Restaurants have no Google-Maps search — a user adds one by pasting the restaurant's website link; PostModal pulls the title + og:image via `/api/search/extract-url` and writes the recommendation with `item_id: null` (restaurants don't live in the shared `items` catalog).
- **Palette:** the light linen theme in `src/app/lib/theme.ts` is the only palette. Pull colors from there, not from ad-hoc hex values.
