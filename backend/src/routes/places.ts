import type { FastifyInstance } from "fastify";
import { prisma } from "../db.js";
import { logChange } from "../tree-context.js";

// Photon (komoot's OpenStreetMap geocoder) rather than Nominatim: it's built
// for search-as-you-type, free and keyless, whereas Nominatim's usage policy
// explicitly forbids autocomplete. Overridable so a self-hosted deployment
// can point at its own Photon instance.
const PHOTON_URL = (process.env.PHOTON_URL || "https://photon.komoot.io").replace(/\/$/, "");

// Settlements and administrative areas only — births/deaths/marriages are
// recorded at town level, and street/house results would just bury them.
const PHOTON_LAYERS = ["city", "locality", "district", "county", "state", "country"];

// Photon's public instance only localizes into these; anything else falls
// back to "default", which is each place's local name (fine for es/pl).
const PHOTON_LANGUAGES = new Set(["en", "de", "fr"]);

export type PlaceSuggestion = {
  label: string;
  lat: number;
  lng: number;
  source: "tree" | "osm";
};

type PhotonFeature = {
  geometry: { coordinates: [number, number] };
  properties: {
    name?: string;
    city?: string;
    county?: string;
    state?: string;
    country?: string;
  };
};

// Family trees keep naming the same handful of towns, so caching identical
// queries in memory spares the shared public Photon instance most repeats.
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;
const photonCache = new Map<string, { at: number; results: PlaceSuggestion[] }>();

function photonLabel(properties: PhotonFeature["properties"]): string {
  const parts = [properties.name, properties.city, properties.county, properties.state, properties.country];
  const unique: string[] = [];
  for (const part of parts) {
    if (part && !unique.includes(part)) unique.push(part);
  }
  return unique.join(", ");
}

async function searchPhoton(
  query: string,
  lang: string | undefined,
  bias: { lat: number; lng: number } | null,
): Promise<PlaceSuggestion[]> {
  const language = lang && PHOTON_LANGUAGES.has(lang) ? lang : "default";
  const biasKey = bias ? `${bias.lat.toFixed(1)},${bias.lng.toFixed(1)}` : "";
  const cacheKey = `${language}:${biasKey}:${query.toLowerCase()}`;
  const cached = photonCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.results;

  const params = new URLSearchParams({ q: query, limit: "6", lang: language });
  for (const layer of PHOTON_LAYERS) params.append("layer", layer);
  if (bias) {
    params.set("lat", bias.lat.toFixed(4));
    params.set("lon", bias.lng.toFixed(4));
  }

  const response = await fetch(`${PHOTON_URL}/api/?${params}`, {
    headers: { "User-Agent": "FamilySeed (self-hosted family tree app)" },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Photon respondió ${response.status}`);

  const body = (await response.json()) as { features?: PhotonFeature[] };
  const results = (body.features ?? [])
    .map((feature) => ({
      label: photonLabel(feature.properties),
      lat: feature.geometry.coordinates[1],
      lng: feature.geometry.coordinates[0],
      source: "osm" as const,
    }))
    .filter((result) => result.label);

  if (photonCache.size >= CACHE_MAX_ENTRIES) {
    photonCache.delete(photonCache.keys().next().value!);
  }
  photonCache.set(cacheKey, { at: Date.now(), results });
  return results;
}

// Fallback for the bulk locate pass only. The public Photon instance has
// been unreachable for stretches (connection refused), and every lookup then
// came back empty — even for towns like Torrejón de Ardoz. Nominatim's usage
// policy allows one-off lookups but forbids autocomplete and caps clients at
// 1 request/second, so it is never used for search-as-you-type and calls
// are serialized through a 1.1s gate.
const NOMINATIM_URL = (process.env.NOMINATIM_URL || "https://nominatim.openstreetmap.org").replace(/\/$/, "");
const NOMINATIM_MIN_INTERVAL_MS = 1100;
const nominatimCache = new Map<string, { at: number; results: PlaceSuggestion[] }>();
let nominatimGate: Promise<void> = Promise.resolve();

function nominatimSlot(): Promise<void> {
  const slot = nominatimGate;
  nominatimGate = slot.then(() => new Promise((resolve) => setTimeout(resolve, NOMINATIM_MIN_INTERVAL_MS)));
  return slot;
}

type NominatimResult = {
  lat: string;
  lon: string;
  name?: string;
  display_name: string;
  address?: Record<string, string | undefined>;
};

function nominatimLabel(result: NominatimResult): string {
  const a = result.address ?? {};
  const parts = [
    result.name || a.city || a.town || a.village || a.hamlet || a.municipality,
    a.county,
    a.state,
    a.country,
  ];
  const unique: string[] = [];
  for (const part of parts) {
    if (part && !unique.includes(part)) unique.push(part);
  }
  return unique.length > 0 ? unique.join(", ") : result.display_name;
}

async function searchNominatim(query: string, lang: string | undefined): Promise<PlaceSuggestion[]> {
  // "Skarżysko/Kamienna"-style separators trip the parser; a space doesn't.
  const q = query.replace(/[/\\]+/g, " ").replace(/\s+/g, " ").trim();
  // No regional bias, unlike Photon: Nominatim only offers a viewbox, and
  // that ranks any village inside it above the well-known city outside it
  // ("Tarnów" proposed hamlets over the city). Its own importance order is
  // the better default here.
  const cacheKey = `${lang ?? ""}:${q.toLowerCase()}`;
  const cached = nominatimCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.results;

  await nominatimSlot();
  const params = new URLSearchParams({ q, format: "jsonv2", limit: "6", addressdetails: "1", featureType: "settlement" });
  const response = await fetch(`${NOMINATIM_URL}/search?${params}`, {
    headers: {
      "User-Agent": "FamilySeed (self-hosted family tree app)",
      ...(lang ? { "Accept-Language": lang } : {}),
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Nominatim respondió ${response.status}`);

  const body = (await response.json()) as NominatimResult[];
  const results = body
    .map((result) => ({
      label: nominatimLabel(result),
      lat: Number(result.lat),
      lng: Number(result.lon),
      source: "osm" as const,
    }))
    .filter((result) => result.label && Number.isFinite(result.lat) && Number.isFinite(result.lng))
    // A town and its same-named county/municipality come back as separate
    // hits with identical labels — keep the first (Nominatim ranks the
    // settlement itself higher).
    .filter((result, i, all) => all.findIndex((other) => other.label === result.label) === i);

  if (nominatimCache.size >= CACHE_MAX_ENTRIES) {
    nominatimCache.delete(nominatimCache.keys().next().value!);
  }
  nominatimCache.set(cacheKey, { at: Date.now(), results });
  return results;
}

// Reverse lookup for the "review located" list: the pass only ever stores
// coordinates (the typed text stays as written), so without this the user
// can't tell whether "Getafe" landed near Madrid or in the Philippines.
// Same gate and policy as searchNominatim — one call per reviewed place.
const reverseCache = new Map<string, { at: number; label: string | null }>();

async function reverseNominatim(lat: number, lng: number, lang: string | undefined): Promise<string | null> {
  // ~100 m buckets: every field pinned from the same suggestion shares one
  // lookup, and nobody records a birth place more precisely than that.
  const cacheKey = `${lang ?? ""}:${lat.toFixed(3)},${lng.toFixed(3)}`;
  const cached = reverseCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.label;

  await nominatimSlot();
  const params = new URLSearchParams({
    lat: lat.toFixed(5),
    lon: lng.toFixed(5),
    format: "jsonv2",
    addressdetails: "1",
    // City level — a street or a farm name would just be noise here.
    zoom: "10",
  });
  const response = await fetch(`${NOMINATIM_URL}/reverse?${params}`, {
    headers: {
      "User-Agent": "FamilySeed (self-hosted family tree app)",
      ...(lang ? { "Accept-Language": lang } : {}),
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Nominatim respondió ${response.status}`);

  const body = (await response.json()) as Partial<NominatimResult> & { error?: string };
  const label = body.error || !body.display_name ? null : nominatimLabel(body as NominatimResult);
  if (reverseCache.size >= CACHE_MAX_ENTRIES) {
    reverseCache.delete(reverseCache.keys().next().value!);
  }
  reverseCache.set(cacheKey, { at: Date.now(), label });
  return label;
}

// Rough centre of the places this tree already located, used to bias the
// geocoder towards the family's own region — so "madr" offers Madrid before
// a same-prefix village in France once the tree has a few Spanish places.
async function treeCentre(treeId: string): Promise<{ lat: number; lng: number } | null> {
  const avg = await prisma.individual.aggregate({
    where: { treeId, deletedAt: null, birthPlaceLat: { not: null }, birthPlaceLng: { not: null } },
    _avg: { birthPlaceLat: true, birthPlaceLng: true },
  });
  const { birthPlaceLat: lat, birthPlaceLng: lng } = avg._avg;
  return lat !== null && lng !== null ? { lat, lng } : null;
}

// Places this tree already located — offered first, so the same village
// typed for the tenth cousin resolves to the exact same point (and label)
// without another round trip to the geocoder.
async function searchTreePlaces(treeId: string, query: string): Promise<PlaceSuggestion[]> {
  const [births, deaths, unions] = await Promise.all([
    prisma.individual.findMany({
      where: { treeId, deletedAt: null, birthPlace: { contains: query }, birthPlaceLat: { not: null }, birthPlaceLng: { not: null } },
      select: { birthPlace: true, birthPlaceLat: true, birthPlaceLng: true },
      distinct: ["birthPlace"],
      take: 10,
    }),
    prisma.individual.findMany({
      where: { treeId, deletedAt: null, deathPlace: { contains: query }, deathPlaceLat: { not: null }, deathPlaceLng: { not: null } },
      select: { deathPlace: true, deathPlaceLat: true, deathPlaceLng: true },
      distinct: ["deathPlace"],
      take: 10,
    }),
    prisma.family.findMany({
      where: { treeId, unionPlace: { contains: query }, unionPlaceLat: { not: null }, unionPlaceLng: { not: null } },
      select: { unionPlace: true, unionPlaceLat: true, unionPlaceLng: true },
      distinct: ["unionPlace"],
      take: 10,
    }),
  ]);

  const byLabel = new Map<string, PlaceSuggestion>();
  const add = (label: string | null, lat: number | null, lng: number | null) => {
    if (label && lat !== null && lng !== null && !byLabel.has(label)) byLabel.set(label, { label, lat, lng, source: "tree" });
  };
  for (const row of births) add(row.birthPlace, row.birthPlaceLat, row.birthPlaceLng);
  for (const row of deaths) add(row.deathPlace, row.deathPlaceLat, row.deathPlaceLng);
  for (const row of unions) add(row.unionPlace, row.unionPlaceLat, row.unionPlaceLng);
  return [...byLabel.values()].slice(0, 5);
}

export type MapEvent = {
  kind: "BIRTH" | "DEATH" | "UNION";
  individualId: string;
  label: string;
  place: string;
  lat: number;
  lng: number;
  dateText: string | null;
};

export type UnlocatedPlace = {
  text: string;
  // How many birth/death/union fields carry this exact text — so the user
  // sees that locating "Sevilla" once pins a dozen people at a stroke.
  uses: number;
};

export type LocatedPlace = {
  text: string;
  uses: number;
  lat: number;
  lng: number;
  // The same text pinned to more than one point (e.g. picked differently in
  // two forms) — relocating from the review list unifies them.
  mixed: boolean;
};

const coordinateProperties = {
  lat: { type: "number", minimum: -90, maximum: 90 },
  lng: { type: "number", minimum: -180, maximum: 180 },
};

// `rename` optionally replaces the typed text too ("Getafe" → "Getafe,
// Comunidad de Madrid, España"). Off by default in the UI: the original
// wording is often deliberate (historical names), so it's opt-in.
const locateBodySchema = {
  type: "object",
  required: ["text", "lat", "lng"],
  properties: {
    text: { type: "string", minLength: 1 },
    ...coordinateProperties,
    rename: { type: "string", minLength: 1, maxLength: 255 },
  },
  additionalProperties: false,
};

const relocateBodySchema = {
  type: "object",
  required: ["text"],
  properties: {
    text: { type: "string", minLength: 1 },
    ...coordinateProperties,
    rename: { type: "string", minLength: 1, maxLength: 255 },
    // Drop the coordinates instead, sending the text back to the
    // "unlocated" list.
    clear: { type: "boolean" },
  },
  additionalProperties: false,
};

type LocateBody = { text: string; lat: number; lng: number; rename?: string };
type RelocateBody = { text: string; lat?: number; lng?: number; rename?: string; clear?: boolean };

type PlaceFieldUpdate = {
  // Restrict to fields with/without coordinates, or leave undefined for all.
  located?: boolean;
  data: { lat: number | null; lng: number | null; text?: string };
};

// Every birth/death/union field whose text is exactly `text`, updated in one
// transaction — the shared core of locate, relocate and un-locate.
async function updatePlaceFields(treeId: string, text: string, { located, data }: PlaceFieldUpdate): Promise<number> {
  // Prisma filter on a field's latitude: only located, only unlocated, or
  // no filter at all.
  const lat = located === undefined ? undefined : located ? { not: null } : null;
  const [births, deaths, unions] = await prisma.$transaction([
    prisma.individual.updateMany({
      where: { treeId, deletedAt: null, birthPlace: text, birthPlaceLat: lat },
      data: { birthPlaceLat: data.lat, birthPlaceLng: data.lng, ...(data.text ? { birthPlace: data.text } : {}) },
    }),
    prisma.individual.updateMany({
      where: { treeId, deletedAt: null, deathPlace: text, deathPlaceLat: lat },
      data: { deathPlaceLat: data.lat, deathPlaceLng: data.lng, ...(data.text ? { deathPlace: data.text } : {}) },
    }),
    prisma.family.updateMany({
      where: { treeId, unionPlace: text, unionPlaceLat: lat },
      data: { unionPlaceLat: data.lat, unionPlaceLng: data.lng, ...(data.text ? { unionPlace: data.text } : {}) },
    }),
  ]);
  return births.count + deaths.count + unions.count;
}

export default async function placeRoutes(fastify: FastifyInstance) {
  // Distinct place texts in this tree that have no coordinates yet, most
  // used first — the worklist for the "locate all" pass in the map view.
  fastify.get("/unlocated", async (request) => {
    const treeId = request.treeId!;
    const [individuals, families] = await Promise.all([
      prisma.individual.findMany({
        where: { treeId, deletedAt: null },
        select: { birthPlace: true, birthPlaceLat: true, deathPlace: true, deathPlaceLat: true },
      }),
      prisma.family.findMany({ where: { treeId, unionPlace: { not: null } }, select: { unionPlace: true, unionPlaceLat: true } }),
    ]);

    const uses = new Map<string, number>();
    const count = (place: string | null, lat: number | null) => {
      const text = place?.trim();
      if (!text || lat !== null) return;
      uses.set(text, (uses.get(text) ?? 0) + 1);
    };
    for (const ind of individuals) {
      count(ind.birthPlace, ind.birthPlaceLat);
      count(ind.deathPlace, ind.deathPlaceLat);
    }
    for (const fam of families) count(fam.unionPlace, fam.unionPlaceLat);

    const result: UnlocatedPlace[] = [...uses.entries()]
      .map(([text, n]) => ({ text, uses: n }))
      .sort((a, b) => b.uses - a.uses || a.text.localeCompare(b.text));
    return result;
  });

  // Pins every still-unlocated field whose text matches exactly. The text
  // itself is left as the user wrote it — only the coordinates are added,
  // so a historical name ("Lemberg") keeps reading as such on the tree
  // while still landing on today's Lviv on the map.
  fastify.post("/locate", { schema: { body: locateBodySchema } }, async (request) => {
    const treeId = request.treeId!;
    const { text, lat, lng, rename } = request.body as LocateBody;
    const trimmed = text.trim();
    const newText = rename?.trim() || undefined;

    const updated = await updatePlaceFields(treeId, trimmed, { located: false, data: { lat, lng, text: newText } });
    if (updated > 0) {
      await logChange({
        treeId,
        userId: request.userId ?? null,
        action: "place.locate",
        entityType: "Tree",
        entityId: treeId,
        summary: `${trimmed}${newText && newText !== trimmed ? ` (→ ${newText})` : ""} → ${updated}`,
      });
    }
    return { updated };
  });

  // Distinct place texts that already have coordinates, for the review tab:
  // the bulk pass makes it easy to accept a wrong proposal, and once a text
  // is located it drops out of /unlocated, so this is the way back to it.
  fastify.get("/located", async (request) => {
    const treeId = request.treeId!;
    const [individuals, families] = await Promise.all([
      prisma.individual.findMany({
        where: { treeId, deletedAt: null },
        select: {
          birthPlace: true,
          birthPlaceLat: true,
          birthPlaceLng: true,
          deathPlace: true,
          deathPlaceLat: true,
          deathPlaceLng: true,
        },
      }),
      prisma.family.findMany({
        where: { treeId, unionPlaceLat: { not: null } },
        select: { unionPlace: true, unionPlaceLat: true, unionPlaceLng: true },
      }),
    ]);

    const byText = new Map<string, LocatedPlace>();
    const add = (place: string | null, lat: number | null, lng: number | null) => {
      const text = place?.trim();
      if (!text || lat === null || lng === null) return;
      const entry = byText.get(text);
      if (!entry) {
        byText.set(text, { text, uses: 1, lat, lng, mixed: false });
        return;
      }
      entry.uses++;
      // ~1 km apart counts as a different pin, not float noise.
      if (Math.abs(entry.lat - lat) > 0.01 || Math.abs(entry.lng - lng) > 0.01) entry.mixed = true;
    };
    for (const ind of individuals) {
      add(ind.birthPlace, ind.birthPlaceLat, ind.birthPlaceLng);
      add(ind.deathPlace, ind.deathPlaceLat, ind.deathPlaceLng);
    }
    for (const fam of families) add(fam.unionPlace, fam.unionPlaceLat, fam.unionPlaceLng);

    return [...byText.values()].sort((a, b) => a.text.localeCompare(b.text));
  });

  // Corrects an already-located text from the review tab: new coordinates,
  // optionally the full name as the new text, or no coordinates at all.
  // Applies to every field with that text, located or not, so a text pinned
  // to two different points ends up on one.
  fastify.post("/relocate", { schema: { body: relocateBodySchema } }, async (request, reply) => {
    const treeId = request.treeId!;
    const { text, lat, lng, rename, clear } = request.body as RelocateBody;
    const trimmed = text.trim();
    const newText = rename?.trim() || undefined;

    if (!clear && (lat === undefined || lng === undefined)) {
      return reply.code(400).send({ error: "Faltan las coordenadas" });
    }
    const coords = clear ? { lat: null, lng: null } : { lat: lat!, lng: lng! };
    const updated = await updatePlaceFields(treeId, trimmed, { data: { ...coords, text: newText } });

    if (updated > 0) {
      await logChange({
        treeId,
        userId: request.userId ?? null,
        action: clear ? "place.unlocate" : "place.relocate",
        entityType: "Tree",
        entityId: treeId,
        summary: `${trimmed}${newText && newText !== trimmed ? ` (→ ${newText})` : ""} → ${updated}`,
      });
    }
    return { updated };
  });

  fastify.get("/reverse", async (request, reply) => {
    const { lat, lng, lang } = request.query as { lat?: string; lng?: string; lang?: string };
    const latNum = Number(lat);
    const lngNum = Number(lng);
    if (!Number.isFinite(latNum) || !Number.isFinite(lngNum) || Math.abs(latNum) > 90 || Math.abs(lngNum) > 180) {
      return reply.code(400).send({ error: "Coordenadas no válidas" });
    }
    try {
      return { label: await reverseNominatim(latNum, lngNum, lang) };
    } catch (error) {
      // The review list still works without it — coordinates and the
      // OpenStreetMap link are shown either way.
      request.log.warn({ err: error }, "Nominatim reverse lookup failed");
      return { label: null };
    }
  });

  fastify.get("/search", async (request) => {
    const { q, lang, bulk } = request.query as { q?: string; lang?: string; bulk?: string };
    const query = q?.trim() ?? "";
    if (query.length < 2) return [];

    const treeId = request.treeId!;
    const [local, centre] = await Promise.all([searchTreePlaces(treeId, query), treeCentre(treeId)]);

    let remote: PlaceSuggestion[] = [];
    try {
      remote = await searchPhoton(query, lang, centre);
    } catch (error) {
      // The geocoder being down/slow must never block typing a place —
      // the field still works as plain text, just without suggestions.
      request.log.warn({ err: error }, "Photon place search failed");
    }

    if (remote.length === 0 && bulk === "1") {
      try {
        remote = await searchNominatim(query, lang);
      } catch (error) {
        request.log.warn({ err: error }, "Nominatim place search failed");
      }
    }

    // Also drops exact repeats within the geocoder's own results (Photon
    // returns a town and its same-named district as two identical labels).
    const seen = new Set(local.map((s) => s.label));
    return [
      ...local,
      ...remote.filter((s) => {
        if (seen.has(s.label)) return false;
        seen.add(s.label);
        return true;
      }),
    ];
  });

  // Every located birth/death/union in the tree, flattened into map pins,
  // plus how many places are still unlocated free text (so the map can say
  // "N places not on the map" instead of silently looking incomplete).
  fastify.get("/map", async (request) => {
    const treeId = request.treeId!;

    const [individuals, families] = await Promise.all([
      prisma.individual.findMany({
        where: { treeId, deletedAt: null },
        select: {
          id: true,
          givenNames: true,
          surname1: true,
          surname2: true,
          birthPlace: true,
          birthPlaceLat: true,
          birthPlaceLng: true,
          birthDateText: true,
          deathPlace: true,
          deathPlaceLat: true,
          deathPlaceLng: true,
          deathDateText: true,
        },
      }),
      prisma.family.findMany({
        where: { treeId, unionPlace: { not: null } },
        select: {
          partner1Id: true,
          partner2Id: true,
          unionPlace: true,
          unionPlaceLat: true,
          unionPlaceLng: true,
          unionDateText: true,
        },
      }),
    ]);

    const names = new Map(
      individuals.map((ind) => [ind.id, [ind.givenNames, ind.surname1, ind.surname2].filter(Boolean).join(" ")]),
    );
    const events: MapEvent[] = [];
    let unlocated = 0;

    for (const ind of individuals) {
      const label = names.get(ind.id)!;
      if (ind.birthPlace) {
        if (ind.birthPlaceLat !== null && ind.birthPlaceLng !== null) {
          events.push({ kind: "BIRTH", individualId: ind.id, label, place: ind.birthPlace, lat: ind.birthPlaceLat, lng: ind.birthPlaceLng, dateText: ind.birthDateText });
        } else {
          unlocated++;
        }
      }
      if (ind.deathPlace) {
        if (ind.deathPlaceLat !== null && ind.deathPlaceLng !== null) {
          events.push({ kind: "DEATH", individualId: ind.id, label, place: ind.deathPlace, lat: ind.deathPlaceLat, lng: ind.deathPlaceLng, dateText: ind.deathDateText });
        } else {
          unlocated++;
        }
      }
    }

    for (const fam of families) {
      // Unions whose partners are all trashed have nobody left to open.
      const partnerIds = [fam.partner1Id, fam.partner2Id].filter((id): id is string => !!id && names.has(id));
      if (partnerIds.length === 0 || !fam.unionPlace) continue;
      if (fam.unionPlaceLat === null || fam.unionPlaceLng === null) {
        unlocated++;
        continue;
      }
      events.push({
        kind: "UNION",
        individualId: partnerIds[0],
        label: partnerIds.map((id) => names.get(id)).join(" & "),
        place: fam.unionPlace,
        lat: fam.unionPlaceLat,
        lng: fam.unionPlaceLng,
        dateText: fam.unionDateText,
      });
    }

    return { events, unlocated };
  });
}
