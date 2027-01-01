import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ShapesIcon } from "./Icons";
import { UNION_STATUS_ICON_PATHS, UNION_TYPE_ICON_PATHS, UnionIconSvg } from "./unionMarkIcons";
import type { UnionStatus, UnionType } from "./api";

// Reuses unionType.*/unionStatus.* (the same labels InfoPanel shows for a
// union's own type/status) rather than a separate, parallel set of legend
// strings — one one-word difference between the two would've been a
// silent inconsistency, not a deliberate one.
const UNION_TYPES: UnionType[] = ["MARRIAGE", "PARTNERSHIP", "EXTRAMARITAL", "UNKNOWN"];
// ONGOING has no icon of its own (see unionMarkIcons.tsx) — the four
// statuses that do are exactly the ones worth explaining here.
const UNION_STATUSES: UnionStatus[] = ["ENDED_BY_DEATH", "DIVORCED", "SEPARATED", "ANNULLED"];

// One of the tool rail's buttons (see treeActionButtons in TreeView.tsx),
// opening the legend the way the statistics button next to it opens its
// panel: a plain click toggles it, resting the pointer on the button for a
// second opens it too, and a press anywhere outside closes it. It used to
// be a trigger of its own in the canvas's bottom-left corner.
export default function Legend() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const hoverTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(hoverTimerRef.current), []);

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(event: PointerEvent) {
      if (anchorRef.current && !anchorRef.current.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [open]);

  function revealOnHover() {
    window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = window.setTimeout(() => setOpen(true), 1000);
  }
  function cancelHover() {
    window.clearTimeout(hoverTimerRef.current);
  }

  return (
    <div className="popover-anchor popover-anchor-up" ref={anchorRef} onMouseEnter={revealOnHover} onMouseLeave={cancelHover}>
      <button
        type="button"
        className="icon-button"
        onClick={() => {
          cancelHover();
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        aria-label={t("legend.title")}
        title={t("legend.title")}
      >
        <ShapesIcon />
      </button>
      {open && (
        <div className="popover popover-dark legend-popover" role="dialog" aria-label={t("legend.title")}>
          <ul className="legend-list">
            {UNION_TYPES.map((type) => (
              <li className="legend-item" key={type}>
                <span className="legend-icon">
                  <UnionIconSvg paths={UNION_TYPE_ICON_PATHS[type]} size={20} />
                </span>
                <span className="legend-label">{t(`unionType.${type}`)}</span>
              </li>
            ))}
          </ul>
          <ul className="legend-list">
            {UNION_STATUSES.map((status) => (
              <li className="legend-item" key={status}>
                <span className="legend-icon">
                  <UnionIconSvg paths={UNION_STATUS_ICON_PATHS[status]!} size={20} />
                </span>
                <span className="legend-label">{t(`unionStatus.${status}`)}</span>
              </li>
            ))}
          </ul>
          <p className="legend-hint">{t("legend.orderHint")}</p>
          <p className="legend-hint">{t("legend.hint")}</p>
        </div>
      )}
    </div>
  );
}
