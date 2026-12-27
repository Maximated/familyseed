import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  fetchLocatedPlaces,
  relocatePlace,
  reversePlace,
  searchPlaces,
  type LocatedPlace,
  type PlaceSuggestion,
} from "./api";

type Props = {
  treeId: string;
  // Fires after any correction, so the "unlocated" tab and the map behind
  // know to refetch (a cleared place goes back to the unlocated list).
  onChanged: () => void;
};

// Same ~100 m bucket the backend caches reverse lookups by.
function coordKey(lat: number, lng: number): string {
  return `${lat.toFixed(3)},${lng.toFixed(3)}`;
}

// Letters NFD doesn't split into base + accent — without this "Bełk" came
// out as "be k" and never matched its own place name.
const UNDECOMPOSABLE: Record<string, string> = { ł: "l", đ: "d", ø: "o", ß: "ss", æ: "ae", œ: "oe", ı: "i", ħ: "h", þ: "th" };

function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[łđøßæœıħþ]/g, (ch) => UNDECOMPOSABLE[ch]);
}

// Lowercase, accent-free words — any script, so a Cyrillic or Greek name
// isn't reduced to nothing either.
function words(text: string): string[] {
  return normalize(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

// A hint, not a verdict: the typed name's first part doesn't appear in what
// the coordinates resolve to. Catches a wrong pick ("Villalba" pinned on
// some other town), but also flags legitimate historical names ("Lemberg"
// → Lviv) — which is why it only marks the row, never changes anything.
function looksMismatched(text: string, label: string): boolean {
  // Only words long enough to mean something ("de", "la", "Oz" can't prove
  // a match, and shouldn't prove a mismatch either).
  const head = words(text.split(",")[0]).filter((word) => word.length > 2);
  if (head.length === 0) return false;
  const haystack = words(label).join(" ");
  return !head.some((word) => haystack.includes(word));
}

type Editing = {
  text: string;
  query: string;
  status: "idle" | "searching" | "ready";
  suggestions: PlaceSuggestion[];
  chosen: number;
};

// Review tab of the locate-places pass: every text that already has
// coordinates, with the name those coordinates actually resolve to — the
// bulk pass only ever stores coordinates (the typed text is kept as is), so
// this is the only place to see that "Getafe" really landed near Madrid,
// and to fix the ones accepted too quickly.
export default function LocatedPlacesReview({ treeId, onChanged }: Props) {
  const { t } = useTranslation();
  const [places, setPlaces] = useState<LocatedPlace[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  // Reverse-geocoded names by coordinate bucket; undefined = not asked yet,
  // null = the geocoder had no name for it (or was unreachable).
  const [labels, setLabels] = useState<Map<string, string | null>>(new Map());
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busyText, setBusyText] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ text: string; message: string } | null>(null);
  const searchTimer = useRef<number | undefined>(undefined);

  function load() {
    return fetchLocatedPlaces(treeId)
      .then(setPlaces)
      .catch((err: Error) => setError(err.message))
      .finally(() => setLoading(false));
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [treeId]);

  // One reverse lookup at a time, in list order — the backend paces these
  // to Nominatim's 1/second anyway, so firing them all at once would only
  // queue up there and hold connections open.
  const reversingRef = useRef(false);
  useEffect(() => {
    if (reversingRef.current) return;
    const next = places.find((p) => !labels.has(coordKey(p.lat, p.lng)));
    if (!next) return;
    reversingRef.current = true;
    const key = coordKey(next.lat, next.lng);
    reversePlace(treeId, next.lat, next.lng)
      .catch(() => null)
      .then((label) => {
        reversingRef.current = false;
        setLabels((prev) => new Map(prev).set(key, label));
      });
  }, [places, labels, treeId]);

  function runSearch(text: string, query: string) {
    setEditing((prev) => (prev && prev.text === text ? { ...prev, status: "searching" } : prev));
    searchPlaces(treeId, query, undefined, { bulk: true })
      .catch(() => [] as PlaceSuggestion[])
      // The tree's own pin for this very text is the one under review —
      // offering it (first, as tree matches are) would just re-save the
      // mistake.
      .then((all) => all.filter((s) => !(s.source === "tree" && s.label === text)))
      .then((suggestions) =>
        setEditing((prev) =>
          prev && prev.text === text && prev.query === query ? { ...prev, status: "ready", suggestions, chosen: 0 } : prev,
        ),
      );
  }

  function startEditing(place: LocatedPlace) {
    setRowError(null);
    setEditing({ text: place.text, query: place.text, status: "idle", suggestions: [], chosen: 0 });
    runSearch(place.text, place.text);
  }

  function handleQueryChange(query: string) {
    if (!editing) return;
    const text = editing.text;
    setEditing({ ...editing, query });
    window.clearTimeout(searchTimer.current);
    searchTimer.current = window.setTimeout(() => {
      if (query.trim().length >= 2) runSearch(text, query.trim());
    }, 400);
  }

  async function apply(text: string, change: Parameters<typeof relocatePlace>[2]) {
    setBusyText(text);
    setRowError(null);
    try {
      await relocatePlace(treeId, text, change);
      setEditing(null);
      await load();
      onChanged();
    } catch (err) {
      setRowError({ text, message: (err as Error).message });
    } finally {
      setBusyText(null);
    }
  }

  const needle = normalize(filter.trim());
  const visible = needle ? places.filter((p) => normalize(p.text).includes(needle)) : places;
  const flaggedCount = places.filter((p) => {
    const label = labels.get(coordKey(p.lat, p.lng));
    return p.mixed || (label ? looksMismatched(p.text, label) : false);
  }).length;

  if (loading) return <p className="status">{t("common.loading")}</p>;
  if (error) return <p className="status status-error">{error}</p>;
  if (places.length === 0) return <p className="status">{t("locatePlaces.review.empty")}</p>;

  return (
    <>
      <p className="field-hint">{t("locatePlaces.review.intro")}</p>
      <input
        type="search"
        className="located-review-filter"
        value={filter}
        placeholder={t("locatePlaces.review.filterPlaceholder")}
        onChange={(e) => setFilter(e.target.value)}
      />
      {flaggedCount > 0 && <p className="field-hint">{t("locatePlaces.review.flaggedSummary", { count: flaggedCount })}</p>}
      <ul className="locate-places-list">
        {visible.map((place) => {
          const label = labels.get(coordKey(place.lat, place.lng));
          const mismatched = label ? looksMismatched(place.text, label) : false;
          const busy = busyText === place.text;
          const isEditing = editing?.text === place.text;
          const osmUrl = `https://www.openstreetmap.org/?mlat=${place.lat}&mlon=${place.lng}#map=12/${place.lat}/${place.lng}`;
          return (
            <li key={place.text}>
              <div className="locate-places-head">
                <strong>{place.text}</strong>
                <span className="locate-places-uses">{t("locatePlaces.uses", { count: place.uses })}</span>
              </div>
              <p className="located-review-where">
                {label === undefined
                  ? t("locatePlaces.review.resolving")
                  : label === null
                    ? t("locatePlaces.review.noName")
                    : t("locatePlaces.review.resolvesTo", { label })}{" "}
                <a href={osmUrl} target="_blank" rel="noopener noreferrer">
                  {t("locatePlaces.review.viewOnMap")}
                </a>
              </p>
              {(mismatched || place.mixed) && (
                <p className="located-review-flag">
                  {place.mixed ? t("locatePlaces.review.mixed") : t("locatePlaces.review.mismatch")}
                </p>
              )}

              {isEditing ? (
                <div className="locate-places-body">
                  <input
                    type="text"
                    value={editing.query}
                    placeholder={t("locatePlaces.searchPlaceholder")}
                    onChange={(e) => handleQueryChange(e.target.value)}
                    disabled={busy}
                    autoFocus
                  />
                  {editing.status !== "ready" ? (
                    <span className="field-hint">{t("locatePlaces.searching")}</span>
                  ) : editing.suggestions.length === 0 ? (
                    <span className="field-hint">{t("locatePlaces.noMatch")}</span>
                  ) : (
                    <div className="locate-places-pick">
                      <select
                        value={editing.chosen}
                        onChange={(e) => setEditing({ ...editing, chosen: Number(e.target.value) })}
                        disabled={busy}
                      >
                        {editing.suggestions.map((s, i) => (
                          <option key={`${s.label}-${s.lat}`} value={i}>
                            {s.label}
                            {s.source === "tree" ? ` (${t("place.inThisTree")})` : ""}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="btn-primary"
                        disabled={busy}
                        onClick={() => {
                          const pick = editing.suggestions[editing.chosen];
                          if (pick) apply(place.text, { lat: pick.lat, lng: pick.lng });
                        }}
                      >
                        {busy ? t("common.saving") : t("locatePlaces.review.save")}
                      </button>
                    </div>
                  )}
                  <div className="located-review-actions">
                    {/* Moving the pin alone keeps the typed text, which is
                        wrong when the text itself is the problem ("USA" for
                        New Haven) — and picking another row's text from
                        this tree is how two spellings of one place merge. */}
                    {editing.status === "ready" && editing.suggestions[editing.chosen] && (
                      <button
                        type="button"
                        className="btn-outline"
                        disabled={busy}
                        onClick={() => {
                          const pick = editing.suggestions[editing.chosen];
                          apply(place.text, { lat: pick.lat, lng: pick.lng, rename: pick.label });
                        }}
                      >
                        {t("locatePlaces.review.saveWithName")}
                      </button>
                    )}
                    <button type="button" className="btn-outline" onClick={() => setEditing(null)} disabled={busy}>
                      {t("common.cancel")}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="located-review-actions">
                  <button type="button" className="btn-outline" onClick={() => startEditing(place)} disabled={busy}>
                    {t("locatePlaces.review.change")}
                  </button>
                  {/* Hidden on a flagged row: there the name is the wrong
                      place's, and adopting it would only bury the error. */}
                  {label && label !== place.text && !mismatched && !place.mixed && (
                    <button
                      type="button"
                      className="btn-outline"
                      disabled={busy}
                      onClick={() => apply(place.text, { lat: place.lat, lng: place.lng, rename: label })}
                    >
                      {t("locatePlaces.review.useName", { label })}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-outline"
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm(t("locatePlaces.review.clearConfirm", { text: place.text, count: place.uses }))) {
                        apply(place.text, { clear: true });
                      }
                    }}
                  >
                    {t("locatePlaces.review.clear")}
                  </button>
                </div>
              )}
              {rowError?.text === place.text && <p className="status status-error">{rowError.message}</p>}
            </li>
          );
        })}
      </ul>
    </>
  );
}
