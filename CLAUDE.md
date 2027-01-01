# FamilySeed

A self-hosted family tree app. See [PRODUCT.md](PRODUCT.md) for who it is for and the product direction.

## Before anything: sync

Work happens from more than one machine. **Run `git fetch` and compare with `origin/main` before analyzing or changing anything.** A local `main` that is behind can be missing whole features; it has happened with the map.

## Stack

- **backend/**: Fastify + Prisma (MySQL/MariaDB) in TypeScript. `npm run dev` (tsx watch), `npm run build` (tsc), `npm run prisma:migrate`.
- **frontend/**: React 19 + Vite, with i18next for es/en/pl. The visual tree uses `family-chart`, the map uses `leaflet`. `npm run build` runs `tsc -b` and then vite, and `npm run lint` runs oxlint.
- **Deploy**: Docker image `ghcr.io/maximated/familyseed`, published from `.github/workflows/docker-publish.yml`. `docker-compose.yml` runs app + MariaDB. Production sits behind BunkerWeb (reverse proxy with an antibot challenge).
- **Versions**: every push to `main` is a release. The workflow takes the last `vX.Y.Z` tag, bumps it, pushes the new tag and publishes the image as `latest`, `X.Y.Z`, `X.Y` and the short sha. The home screen shows "Version X.Y.Z (sha)". The bump is patch by default. If any commit since the last tag has `#minor` or `#major` on a line of its own in its message, that wins. Only a whole line counts, so mentioning a marker in prose doesn't bump anything.
  - **Before every commit, Claude proposes the bump level and why**, and adds the marker as the last line before the trailers once the user agrees:
    - **patch** (no marker): fixes, small tweaks, copy, internal refactors.
    - **#minor**: a new feature or a visible new capability (a new view, import format, tool in tree management).
    - **#major**: anything a self-hosted deploy must act on, such as a migration that can't roll back, a removed feature, or a changed env var or backup format.
- Routes are tree-scoped (`request.treeId`) and live in `backend/src/routes/*.ts`. Changes are recorded with `logChange` (`tree-context.ts`).

## Features and where they live

- **Visual tree**: `TreeView.tsx` (the header holds the map, statistics, export, etc.).
- **Places and map**:
  - Every place (`birthPlace`, `deathPlace`, union `unionPlace`) is free text plus optional coordinates `*PlaceLat`/`*PlaceLng`. Typing over a place that was picked from the suggestions clears its coordinates.
  - `PlaceInput.tsx` gives suggestions while typing. Places already located in the tree come first, then OpenStreetMap through a Photon proxy (`backend/src/routes/places.ts`, `/search`). Results are biased toward the tree's centroid and cached in memory. `PHOTON_URL` lets a deployment use its own geocoder. If the public Photon fails (it has been unreachable for stretches), **only the bulk pass** (`bulk=1`) falls back to Nominatim, which is rate limited to 1 req/s. It must never be used for autocomplete, because its usage policy forbids that. `NOMINATIM_URL` overrides it.
  - `MapView.tsx` shows the map of births, deaths and unions, with filters, birth→death paths and a "N places not located" notice.
  - `LocatePlacesView.tsx` is the bulk-locate pass: one row per distinct text (`/unlocated`), with a proposed match and an editable search. Confirming (`/locate`) pins every field that has that exact text. By default it keeps the typed text, with an opt-in toggle to replace it with the geocoder's full name. A second tab, "Review located" (`LocatedPlacesReview.tsx`, `/located`), lists texts that already have coordinates. Each shows the name its point resolves to (`/reverse`, Nominatim) and is flagged when the typed name doesn't match it or when the same text sits on different points. From there you can relocate, adopt the full name, or clear (`/relocate`). It opens from the map and from Statistics → Tree management.
  - Coordinates travel through copy between trees, duplicate merge, the backup .zip, GEDCOM (`PLAC.MAP LATI/LONG`) and CSV (`*_lat`/`*_lng` columns).
- **Lineages**: groupings of people by surname (`Lineage` + `IndividualLineage`, manual membership, auto-derived from `surname1`/`surname1BirthName` on create/edit/import via `deriveLineagesFromSurnames`).
  - How names are compared lives in `backend/src/lineage-names.ts`. `lineageMatchKey` is the surname ignoring case, dashes, Unicode composition, gender endings (-ski/-ska, -ny/-na, -ov/-ova, -ák/-áková…) and any trailing qualifier. `lineageIdentityKey` also includes the qualifier. Accents are *not* ignored automatically ("Peña" ≠ "Pena"); `accentFreeKey` only feeds suggestions.
  - Unrelated families with the same surname are told apart by a qualifier: "García (Toledo)". When a surname matches several lineages, a person joins the one their parents/children/siblings are in (so create derives *after* attaching the relationship). `/lineages/derive` merges only by identity key, so it never folds a qualified lineage back in.
  - `LineageReviewView.tsx` (`/lineages/review`) shows likely duplicates (same name, accents only, one letter apart) and lineages whose members form groups with no recorded kinship. Kinship there means parent↔child or siblings through members only, never partners. Merges go through `/lineages/merge` and splits through `/lineages/:id/split`. Renaming onto an existing name returns 409 `LINEAGE_NAME_TAKEN` and the manager offers the merge. Dismissals are kept in localStorage.
- **Statistics and tree management**: `TreeStatsView.tsx` covers duplicates (`DuplicatesView`), unrelated people (`RelationshipWizard`, which also runs after an import), locate places, lineage review, trash and the integrity checker (`IntegrityIssuesView`, `backend/src/tree-integrity.ts`).
- **Import/export**: GEDCOM (`gedcom.ts`), CSV (`csv.ts`, `CsvGridImport.tsx`), full backup .zip with media (`routes/backup.ts`), PNG/SVG image export (`ExportImagePanel.tsx`).
- **Appearance**: light/dark mode and the color palette are two independent, app-wide preferences saved on the account (`User.theme`/`User.palette`, `PATCH /auth/me/appearance`) so they follow the user across devices. `theme.ts` writes them onto `<html>` as `data-theme` and `data-palette` and keeps a localStorage copy, read at load so there is no flash of the default palette before the session check answers. On sign-in the account's values win, and a preference the account has never stored is seeded from the browser. They are set in Settings, and the tree's tool rail has a light/dark toggle. "Forest" is the default tokens at the top of `App.css`. The other palettes (slate, burgundy, sepia, vintage) live in `palettes.css`, and each one sets both modes. The swatches in `SettingsScreen.tsx` (`PALETTE_PREVIEW`) repeat each palette's colors and must stay in step with `palettes.css`. The tree watermark is a CSS mask filled with `--color-forest`, and the map markers read `--color-map-*` when they are drawn.
- **Media**: photos and documents for people (`PersonMedia.tsx`) and for unions (family media).

## Conventions

- Every visible string goes through i18n, in all three locales (`frontend/src/locales/{es,en,pl}.json`).
- Every color goes through the tokens at the top of `App.css` (`--color-*`, with their dark-mode values), never a literal, so palettes and dark mode reach it. Tints are `color-mix(in srgb, var(--color-…) N%, transparent)`. Shadows use `--color-shadow-tint`, not `--color-forest`, which turns pale in dark mode. The only literals left on purpose are neutrals that never change: black shadows and backdrops, the photo lightbox, white text on filled buttons, the gold crown, the Google button, and the palette swatches in Settings.
- Comments explain *why*, not what. Keep the style of the existing comments.
- The Safari-on-27" monitor quirks and Brave's inverted colors belong to the user's own setup. They are not app bugs to chase.
