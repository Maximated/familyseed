import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  fetchLineageReview,
  mergeLineages,
  splitLineage,
  type LineageDuplicateSuggestion,
  type LineageReviewPerson,
  type LineageSplitSuggestion,
} from "./api";

type Props = {
  treeId: string;
  // Fires after any merge/split so whatever lists lineages behind this
  // refetches.
  onChanged: () => void;
  onClose: () => void;
};

type Tab = "duplicates" | "splits";

// "Not the same family" / "it is one family" answers are remembered per
// browser — the review is advice, and a suggestion the user already
// rejected shouldn't come back every time it's opened. Keyed so that a
// changed situation (a third spelling appears, a lineage gains another
// group) asks again.
function dismissedStorageKey(treeId: string) {
  return `familyseed:lineage-review-dismissed:${treeId}`;
}

function loadDismissed(treeId: string): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(dismissedStorageKey(treeId)) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

function duplicateKey(s: LineageDuplicateSuggestion) {
  return `dup:${s.lineages.map((l) => l.id).sort().join(",")}`;
}

function splitKey(s: LineageSplitSuggestion) {
  return `split:${s.lineage.id}:${s.groups.length}`;
}

function PeopleSample({ sample, total }: { sample: LineageReviewPerson[]; total: number }) {
  const { t } = useTranslation();
  const rest = total - sample.length;
  return (
    <p className="lineage-review-people">
      {sample.map((p) => p.label).join(" · ")}
      {rest > 0 && ` · ${t("lineageReview.andMore", { count: rest })}`}
    </p>
  );
}

export default function LineageReviewView({ treeId, onChanged, onClose }: Props) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<Tab>("duplicates");
  const [duplicates, setDuplicates] = useState<LineageDuplicateSuggestion[]>([]);
  const [splits, setSplits] = useState<LineageSplitSuggestion[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(() => loadDismissed(treeId));
  const [showDismissed, setShowDismissed] = useState(false);
  // Which lineage name each duplicate group keeps, by suggestion key.
  const [keepChoice, setKeepChoice] = useState<Record<string, string>>({});
  const [splitting, setSplitting] = useState<{ key: string; groupIndex: number; name: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ key: string; message: string } | null>(null);

  function load() {
    return fetchLineageReview(treeId)
      .then((review) => {
        setDuplicates(review.duplicates);
        setSplits(review.splits);
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setLoading(false));
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [treeId]);

  function toggleDismissed(key: string) {
    setDismissed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      localStorage.setItem(dismissedStorageKey(treeId), JSON.stringify([...next]));
      return next;
    });
  }

  async function run(key: string, action: () => Promise<unknown>) {
    setBusy(key);
    setRowError(null);
    try {
      await action();
      setSplitting(null);
      await load();
      onChanged();
    } catch (err) {
      setRowError({ key, message: (err as Error).message });
    } finally {
      setBusy(null);
    }
  }

  const visibleDuplicates = duplicates.filter((d) => showDismissed || !dismissed.has(duplicateKey(d)));
  const visibleSplits = splits.filter((s) => showDismissed || !dismissed.has(splitKey(s)));
  const pendingDuplicates = duplicates.filter((d) => !dismissed.has(duplicateKey(d))).length;
  const pendingSplits = splits.filter((s) => !dismissed.has(splitKey(s))).length;
  const hiddenCount =
    tab === "duplicates" ? duplicates.length - pendingDuplicates : splits.length - pendingSplits;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-panel lineage-review-panel" onClick={(e) => e.stopPropagation()}>
        <h2>{t("lineageReview.title")}</h2>
        <div className="info-panel-tabs" role="tablist">
          {(["duplicates", "splits"] as const).map((key) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              className={`info-panel-tab${tab === key ? " info-panel-tab-active" : ""}`}
              onClick={() => setTab(key)}
            >
              {t(key === "duplicates" ? "lineageReview.tabDuplicates" : "lineageReview.tabSplits", {
                count: key === "duplicates" ? pendingDuplicates : pendingSplits,
              })}
            </button>
          ))}
        </div>

        {loading && <p className="status">{t("common.loading")}</p>}
        {error && <p className="status status-error">{error}</p>}

        {!loading && !error && tab === "duplicates" && (
          <>
            <p className="field-hint">{t("lineageReview.duplicatesIntro")}</p>
            {visibleDuplicates.length === 0 && <p className="status">{t("lineageReview.noDuplicates")}</p>}
            <ul className="locate-places-list">
              {visibleDuplicates.map((suggestion) => {
                const key = duplicateKey(suggestion);
                const keepId = keepChoice[key] ?? suggestion.lineages[0].id;
                const keep = suggestion.lineages.find((l) => l.id === keepId)!;
                const isDismissed = dismissed.has(key);
                return (
                  <li key={key} className={isDismissed ? "is-applied" : undefined}>
                    <p className="lineage-review-reason">{t(`lineageReview.reason.${suggestion.reason}`)}</p>
                    <p className={suggestion.related ? "lineage-review-related" : "located-review-flag"}>
                      {t(suggestion.related ? "lineageReview.related" : "lineageReview.unrelated")}
                    </p>
                    <fieldset className="lineage-review-choices">
                      <legend className="field-hint">{t("lineageReview.keepName")}</legend>
                      {suggestion.lineages.map((lineage) => (
                        <label key={lineage.id} className="lineage-review-choice">
                          <input
                            type="radio"
                            name={key}
                            checked={keepId === lineage.id}
                            onChange={() => setKeepChoice((prev) => ({ ...prev, [key]: lineage.id }))}
                            disabled={busy === key}
                          />
                          <span>
                            <strong>{lineage.name}</strong>{" "}
                            <span className="locate-places-uses">{t("lineageReview.people", { count: lineage.memberCount })}</span>
                            <PeopleSample sample={lineage.sample} total={lineage.memberCount} />
                          </span>
                        </label>
                      ))}
                    </fieldset>
                    <div className="located-review-actions">
                      <button
                        type="button"
                        className="btn-primary"
                        disabled={busy !== null}
                        onClick={() => {
                          const others = suggestion.lineages.filter((l) => l.id !== keepId);
                          // Merging two unrelated families is the one mistake
                          // this view exists to prevent — ask once more.
                          if (!suggestion.related && !window.confirm(t("lineageReview.mergeUnrelatedConfirm", { name: keep.name }))) {
                            return;
                          }
                          run(key, () => mergeLineages(treeId, keepId, others.map((l) => l.id)));
                        }}
                      >
                        {busy === key ? t("common.saving") : t("lineageReview.merge", { name: keep.name })}
                      </button>
                      <button type="button" className="btn-outline" onClick={() => toggleDismissed(key)} disabled={busy !== null}>
                        {t(isDismissed ? "lineageReview.undoDismiss" : "lineageReview.notSameFamily")}
                      </button>
                    </div>
                    {isDismissed && <p className="field-hint">{t("lineageReview.notSameFamilyHint")}</p>}
                    {rowError?.key === key && <p className="status status-error">{rowError.message}</p>}
                  </li>
                );
              })}
            </ul>
          </>
        )}

        {!loading && !error && tab === "splits" && (
          <>
            <p className="field-hint">{t("lineageReview.splitsIntro")}</p>
            {visibleSplits.length === 0 && <p className="status">{t("lineageReview.noSplits")}</p>}
            <ul className="locate-places-list">
              {visibleSplits.map((suggestion) => {
                const key = splitKey(suggestion);
                const isDismissed = dismissed.has(key);
                return (
                  <li key={key} className={isDismissed ? "is-applied" : undefined}>
                    <div className="locate-places-head">
                      <strong>{suggestion.lineage.name}</strong>
                      <span className="locate-places-uses">
                        {t("lineageReview.people", { count: suggestion.lineage.memberCount })}
                      </span>
                    </div>
                    <p className="field-hint">
                      {t("lineageReview.groupsSummary", { count: suggestion.groups.length })}
                      {suggestion.loose > 0 && ` ${t("lineageReview.loose", { count: suggestion.loose })}`}
                    </p>
                    <ol className="lineage-review-groups">
                      {suggestion.groups.map((group, index) => {
                        const isSplitting = splitting?.key === key && splitting.groupIndex === index;
                        return (
                          <li key={group.memberIds[0]}>
                            <span className="lineage-review-group-size">{t("lineageReview.people", { count: group.size })}</span>
                            <PeopleSample sample={group.sample} total={group.size} />
                            {isSplitting ? (
                              <div className="locate-places-pick">
                                <input
                                  type="text"
                                  value={splitting.name}
                                  onChange={(e) => setSplitting({ ...splitting, name: e.target.value })}
                                  placeholder={t("lineageReview.splitNamePlaceholder")}
                                  autoFocus
                                  disabled={busy !== null}
                                />
                                <button
                                  type="button"
                                  className="btn-primary"
                                  disabled={busy !== null || !splitting.name.trim()}
                                  onClick={() =>
                                    run(key, () => splitLineage(treeId, suggestion.lineage.id, group.memberIds, splitting.name.trim()))
                                  }
                                >
                                  {busy === key ? t("common.saving") : t("lineageReview.splitConfirm")}
                                </button>
                                <button type="button" className="btn-outline" onClick={() => setSplitting(null)} disabled={busy !== null}>
                                  {t("common.cancel")}
                                </button>
                              </div>
                            ) : (
                              // The biggest group keeps the lineage's name;
                              // only the others are offered as a new one.
                              index > 0 &&
                              !isDismissed && (
                                <div className="located-review-actions">
                                  <button
                                    type="button"
                                    className="btn-outline"
                                    disabled={busy !== null}
                                    onClick={() =>
                                      setSplitting({ key, groupIndex: index, name: `${suggestion.lineage.name} (${index + 1})` })
                                    }
                                  >
                                    {t("lineageReview.split")}
                                  </button>
                                </div>
                              )
                            )}
                          </li>
                        );
                      })}
                    </ol>
                    <div className="located-review-actions">
                      <button type="button" className="btn-outline" onClick={() => toggleDismissed(key)} disabled={busy !== null}>
                        {t(isDismissed ? "lineageReview.undoDismiss" : "lineageReview.sameFamily")}
                      </button>
                    </div>
                    {rowError?.key === key && <p className="status status-error">{rowError.message}</p>}
                  </li>
                );
              })}
            </ul>
          </>
        )}

        {hiddenCount > 0 && (
          <button type="button" className="union-notes-edit-link" onClick={() => setShowDismissed((v) => !v)}>
            {t(showDismissed ? "lineageReview.hideDismissed" : "lineageReview.showDismissed", { count: hiddenCount })}
          </button>
        )}

        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            {t("common.close")}
          </button>
        </div>
      </div>
    </div>
  );
}
