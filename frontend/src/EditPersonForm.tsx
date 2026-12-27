import { useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import {
  addIndividualLineage,
  addParent,
  clearMyIdentity,
  createFamily,
  createLineage,
  deleteFamily,
  deleteIndividual,
  fetchIndividualRelations,
  fetchLineages,
  mediaUrl,
  placeValue,
  EMPTY_PLACE,
  removeIndividualLineage,
  removeParent,
  setMyIdentity,
  updateIndividual,
  uploadPersonPhoto,
  type DatePrecision,
  type Individual,
  type Lineage,
  type Partnership,
  type PlaceValue,
  type RelatedPerson,
  type Sex,
  type UpdateIndividualPayload,
} from "./api";
import { resizeImage } from "./media";
import { convertHeicIfNeeded } from "./heic";
import PersonPicker from "./PersonPicker";
import PlaceInput from "./PlaceInput";
import PersonMediaTab from "./PersonMedia";
import PhotoCropModal from "./PhotoCropModal";
import PhotoDropzone from "./PhotoDropzone";
import IOSToggle from "./IOSToggle";
import TitlesEditor, { type TitleDraft, draftsFromTitles, emptyTitleDraft, titlesPayload } from "./TitlesEditor";
import { Trash2Icon } from "./Icons";
import { checkParentChildWarning } from "./relationshipGuards";
import { unknownGivenNameFor } from "./unknownPerson";
import { surnameSuggestion } from "./surnameSuggestions";
import SurnameSuggestion from "./SurnameSuggestion";
import type { TreePerson } from "./api";

// The backend stores full ISO timestamps (UTC midnight) for date-value
// fields; `<input type="date">` needs just the `YYYY-MM-DD` prefix.
function toDateInputValue(iso: string | null): string {
  return iso ? iso.slice(0, 10) : "";
}

type Props = {
  treeId: string;
  personId: string;
  // The whole tree's people — used only to check a proposed parent/child
  // link for genealogical loops (see relationshipGuards) before it's sent.
  people: TreePerson[];
  onSaved: (personId: string) => void;
  onDeleted: () => void;
  onClose: () => void;
  // Adding a parent takes effect immediately (its own API call, not part of
  // the "Guardar" submit below) — this lets the tree behind the modal
  // reflect it right away instead of only after the whole form is saved.
  onRelationsChanged: () => void;
  // Whichever person the current user has marked "Este soy yo" within this
  // tree, or null — lifted up to TreeView so a toggle flip here is
  // reflected everywhere else (e.g. a different person's form, or the
  // statistics panel) without needing that other place to be mounted.
  myIdentityPersonId: string | null;
  onIdentityChanged: (personId: string | null) => void;
};

export default function EditPersonForm({
  treeId,
  personId,
  people,
  onSaved,
  onDeleted,
  onClose,
  onRelationsChanged,
  myIdentityPersonId,
  onIdentityChanged,
}: Props) {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [identityError, setIdentityError] = useState<string | null>(null);

  // A dedicated call, not folded into handleSave's updateIndividual payload
  // below — that's a PATCH, which the backend blocks for a VIEWER, and
  // "this is me" must work for VIEWERs too. Optimistic: flips the shared
  // state before the request resolves, rolls back on failure.
  async function handleToggleMyIdentity() {
    const isMe = myIdentityPersonId === personId;
    const previous = myIdentityPersonId;
    onIdentityChanged(isMe ? null : personId);
    setIdentityError(null);
    try {
      if (isMe) await clearMyIdentity(treeId);
      else await setMyIdentity(treeId, personId);
    } catch (err) {
      onIdentityChanged(previous);
      setIdentityError(err instanceof Error ? err.message : String(err));
    }
  }

  const [givenNames, setGivenNames] = useState("");
  const [surname1, setSurname1] = useState("");
  const [surname2, setSurname2] = useState("");
  const [surname1BirthName, setSurname1BirthName] = useState("");
  const [alias, setAlias] = useState("");
  // Royalty/nobility: the toggle unfolds the titles list, and the primary
  // title takes over the card's name line (see titles.ts).
  const [hasTitles, setHasTitles] = useState(false);
  const [titles, setTitles] = useState<TitleDraft[]>([]);
  const [sex, setSex] = useState<Sex>("UNKNOWN");
  // A consistent, auto-filled placeholder identity for someone real but
  // unidentified (e.g. an ancestor whose name was never passed down) —
  // instead of everyone hand-typing their own "Desconocido" and drifting
  // out of sync with each other. See the effect below for the actual fill.
  const [isUnknownPerson, setIsUnknownPerson] = useState(false);
  const [birthDateText, setBirthDateText] = useState("");
  const [birthDateValue, setBirthDateValue] = useState("");
  const [birthDatePrecision, setBirthDatePrecision] = useState<DatePrecision>("EXACT");
  const [birthPlace, setBirthPlace] = useState<PlaceValue>(EMPTY_PLACE);
  const [deathDateText, setDeathDateText] = useState("");
  const [deathDateValue, setDeathDateValue] = useState("");
  const [deathDatePrecision, setDeathDatePrecision] = useState<DatePrecision>("EXACT");
  const [deathPlace, setDeathPlace] = useState<PlaceValue>(EMPTY_PLACE);
  const [notes, setNotes] = useState("");
  const [biography, setBiography] = useState("");
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [photoPreview, setPhotoPreview] = useState<string | null>(null);
  const [cropSource, setCropSource] = useState<File | null>(null);
  const [convertingPhoto, setConvertingPhoto] = useState(false);

  const [parents, setParents] = useState<RelatedPerson[]>([]);
  const [addingParent, setAddingParent] = useState(false);
  const [parentError, setParentError] = useState<string | null>(null);
  // Set only for the "SPOUSE" warning (see relationshipGuards) — SELF/CYCLE
  // are hard-blocked outright since they're never genealogically valid, but
  // marrying-and-parenting the same person, while unusual, isn't actually
  // impossible, so this just asks for a second confirmation instead.
  const [pendingParent, setPendingParent] = useState<Individual | null>(null);

  const [children, setChildren] = useState<RelatedPerson[]>([]);
  const [addingChild, setAddingChild] = useState(false);
  const [childError, setChildError] = useState<string | null>(null);
  const [pendingChild, setPendingChild] = useState<Individual | null>(null);

  const [partnerships, setPartnerships] = useState<Partnership[]>([]);
  const [addingPartner, setAddingPartner] = useState(false);
  const [partnerError, setPartnerError] = useState<string | null>(null);
  // Deleting a union is more consequential than unlinking a parent/child
  // (see deleteFamily's own comment in api.ts — any children recorded
  // under it stop being linked to these two partners) — confirmed first,
  // same delete-confirm pattern used elsewhere in this form.
  const [pendingRemovePartner, setPendingRemovePartner] = useState<Partnership | null>(null);

  const [lineages, setLineages] = useState<Lineage[]>([]);
  const [lineageIds, setLineageIds] = useState<string[]>([]);
  const [addingLineage, setAddingLineage] = useState(false);
  const [newLineageName, setNewLineageName] = useState("");
  const [lineageError, setLineageError] = useState<string | null>(null);

  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    fetchIndividualRelations(treeId, personId)
      .then(({ individual: person, parents, children, partnerships }) => {
        setGivenNames(person.givenNames);
        setSurname1(person.surname1);
        setSurname2(person.surname2 ?? "");
        setSurname1BirthName(person.surname1BirthName ?? "");
        setAlias(person.alias ?? "");
        setHasTitles(person.hasTitles ?? false);
        setTitles(draftsFromTitles(person.titles));
        setSex(person.sex);
        setBirthDateText(person.birthDateText ?? "");
        setBirthDateValue(toDateInputValue(person.birthDateValue));
        setBirthDatePrecision(person.birthDatePrecision ?? "EXACT");
        setBirthPlace(placeValue(person.birthPlace, person.birthPlaceLat, person.birthPlaceLng));
        setDeathDateText(person.deathDateText ?? "");
        setDeathDateValue(toDateInputValue(person.deathDateValue));
        setDeathDatePrecision(person.deathDatePrecision ?? "EXACT");
        setDeathPlace(placeValue(person.deathPlace, person.deathPlaceLat, person.deathPlaceLng));
        setNotes(person.notes ?? "");
        setBiography(person.biography ?? "");
        setPhotoPreview(person.photoUrl ? mediaUrl(person.photoUrl) : null);
        setParents(parents);
        setChildren(children);
        setPartnerships(partnerships);
        setLineageIds(person.lineageIds ?? []);
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setLoading(false));
    fetchLineages(treeId)
      .then(setLineages)
      .catch(() => {
        // The rest of the form still works without the lineage list.
      });
  }, [treeId, personId]);

  useEffect(() => {
    if (!isUnknownPerson) return;
    setGivenNames(unknownGivenNameFor(t, sex));
    setSurname1(t("personFields.unknownSurname"));
  }, [isUnknownPerson, sex, t]);

  // Applied immediately (its own API call), not batched with the "Guardar"
  // submit below — surname-derived lineages are added automatically on
  // every save (see the backend's deriveLineagesFromSurnames), so a
  // "replace the whole set with this stale snapshot" call from here would
  // race with that and could wipe out a membership the save had just added.
  async function toggleLineage(id: string) {
    setLineageError(null);
    const wasActive = lineageIds.includes(id);
    setLineageIds((prev) => (wasActive ? prev.filter((x) => x !== id) : [...prev, id]));
    try {
      if (wasActive) await removeIndividualLineage(treeId, personId, id);
      else await addIndividualLineage(treeId, personId, id);
      onRelationsChanged();
    } catch (err) {
      setLineageIds((prev) => (wasActive ? [...prev, id] : prev.filter((x) => x !== id)));
      setLineageError((err as Error).message);
    }
  }

  async function handleCreateLineage() {
    if (!newLineageName.trim()) return;
    setLineageError(null);
    try {
      const lineage = await createLineage(treeId, newLineageName.trim());
      await addIndividualLineage(treeId, personId, lineage.id);
      // Creating a name that already exists (another case, another "á")
      // returns that lineage rather than a second one — don't list it twice.
      setLineages((prev) => (prev.some((l) => l.id === lineage.id) ? prev : [...prev, lineage]));
      setLineageIds((prev) => (prev.includes(lineage.id) ? prev : [...prev, lineage.id]));
      setNewLineageName("");
      setAddingLineage(false);
      onRelationsChanged();
    } catch (err) {
      setLineageError((err as Error).message);
    }
  }

  async function performAddParent(parent: Individual) {
    setParentError(null);
    setPendingParent(null);
    try {
      await addParent(treeId, personId, parent.id);
      const { parents: updatedParents } = await fetchIndividualRelations(treeId, personId);
      setParents(updatedParents);
      setAddingParent(false);
      onRelationsChanged();
    } catch (err) {
      setParentError((err as Error).message);
    }
  }

  function handleAddParent(parent: Individual) {
    const warning = checkParentChildWarning(people, parent.id, personId);
    if (warning === "SELF" || warning === "CYCLE") {
      setParentError(t(`relationshipWarning.${warning === "SELF" ? "self" : "cycle"}`));
      return;
    }
    if (warning === "SPOUSE") {
      setParentError(null);
      setPendingParent(parent);
      return;
    }
    performAddParent(parent);
  }

  // Same addParent endpoint as above, just with the roles reversed: this
  // person becomes the picked individual's parent, instead of the picked
  // individual becoming this person's parent.
  async function performAddChild(child: Individual) {
    setChildError(null);
    setPendingChild(null);
    try {
      await addParent(treeId, child.id, personId);
      const { children: updatedChildren } = await fetchIndividualRelations(treeId, personId);
      setChildren(updatedChildren);
      setAddingChild(false);
      onRelationsChanged();
    } catch (err) {
      setChildError((err as Error).message);
    }
  }

  function handleAddChild(child: Individual) {
    const warning = checkParentChildWarning(people, personId, child.id);
    if (warning === "SELF" || warning === "CYCLE") {
      setChildError(t(`relationshipWarning.${warning === "SELF" ? "self" : "cycle"}`));
      return;
    }
    if (warning === "SPOUSE") {
      setChildError(null);
      setPendingChild(child);
      return;
    }
    performAddChild(child);
  }

  // Defaults the new union to MARRIAGE, same as RelationshipWizard's own
  // partner step — refining the type/status/date is one click away
  // afterward via the union's own info panel, so it isn't duplicated here.
  async function handleAddPartner(partner: Individual) {
    setPartnerError(null);
    try {
      await createFamily(treeId, { partner1Id: personId, partner2Id: partner.id, unionType: "MARRIAGE" });
      const { partnerships: updatedPartnerships } = await fetchIndividualRelations(treeId, personId);
      setPartnerships(updatedPartnerships);
      setAddingPartner(false);
      onRelationsChanged();
    } catch (err) {
      setPartnerError((err as Error).message);
    }
  }

  async function handleRemovePartner(familyId: string) {
    setPartnerError(null);
    try {
      await deleteFamily(treeId, familyId);
      const { partnerships: updatedPartnerships } = await fetchIndividualRelations(treeId, personId);
      setPartnerships(updatedPartnerships);
      setPendingRemovePartner(null);
      onRelationsChanged();
    } catch (err) {
      setPartnerError((err as Error).message);
    }
  }

  // Undoes a wrongly-picked parent — a mistake here is easy to make (the
  // picker only searches by name) and previously the only fix was deleting
  // the person entirely and starting over.
  async function handleRemoveParent(parentId: string) {
    setParentError(null);
    try {
      await removeParent(treeId, personId, parentId);
      const { parents: updatedParents } = await fetchIndividualRelations(treeId, personId);
      setParents(updatedParents);
      onRelationsChanged();
    } catch (err) {
      setParentError((err as Error).message);
    }
  }

  // Same removeParent endpoint, roles reversed like handleAddChild above.
  async function handleRemoveChild(childId: string) {
    setChildError(null);
    try {
      await removeParent(treeId, childId, personId);
      const { children: updatedChildren } = await fetchIndividualRelations(treeId, personId);
      setChildren(updatedChildren);
      onRelationsChanged();
    } catch (err) {
      setChildError((err as Error).message);
    }
  }

  async function handlePhotoFile(file: File) {
    setConvertingPhoto(true);
    setError(null);
    try {
      setCropSource(await convertHeicIfNeeded(file));
    } catch {
      setError(t("personFields.heicError"));
    } finally {
      setConvertingPhoto(false);
    }
  }

  function handlePhotoCropped(cropped: File) {
    setPhotoFile(cropped);
    setPhotoPreview(URL.createObjectURL(cropped));
    setCropSource(null);
  }

  // Once anything has been typed, a tap on the backdrop no longer closes
  // the form (on a phone the panel leaves a thin strip of backdrop at each
  // side that's easy to hit while scrolling, and everything typed so far
  // was lost without warning); the Cancel button still does. The
  // beforeunload guard covers a reload/close for the same reason, where
  // the browser supports it.
  const dirtyRef = useRef(false);
  function markDirty() {
    dirtyRef.current = true;
  }
  function handleBackdropClick() {
    if (!dirtyRef.current) onClose();
  }
  useEffect(() => {
    function warn(event: BeforeUnloadEvent) {
      if (!dirtyRef.current) return;
      event.preventDefault();
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!givenNames.trim() || !surname1.trim()) {
      setError(t("editPerson.validationRequired"));
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      // `null` (not `undefined`) for anything the user cleared — this is an
      // edit form for an existing record, so an emptied field means "remove
      // this," not "leave it as whatever's already saved."
      const payload: UpdateIndividualPayload = {
        givenNames: givenNames.trim(),
        surname1: surname1.trim(),
        surname2: surname2.trim() || null,
        surname1BirthName: surname1BirthName.trim() || null,
        alias: alias.trim() || null,
        // Toggled on with nothing filled in is the same as off — no title
        // to name the card by. The list is still sent (empty) so stale
        // rows from an earlier save don't linger.
        hasTitles: hasTitles && titlesPayload(titles).length > 0,
        titles: hasTitles ? titlesPayload(titles) : [],
        sex,
        birthDateText: birthDateText.trim() || null,
        birthDateValue: birthDateValue || null,
        birthDatePrecision: birthDateValue ? birthDatePrecision : null,
        birthPlace: birthPlace.text.trim() || null,
        birthPlaceLat: birthPlace.lat,
        birthPlaceLng: birthPlace.lng,
        deathDateText: deathDateText.trim() || null,
        deathDateValue: deathDateValue || null,
        deathDatePrecision: deathDateValue ? deathDatePrecision : null,
        deathPlace: deathPlace.text.trim() || null,
        deathPlaceLat: deathPlace.lat,
        deathPlaceLng: deathPlace.lng,
        notes: notes.trim() || null,
        biography: biography.trim() || null,
      };
      await updateIndividual(treeId, personId, payload);
      // Saving can auto-derive a new lineage from the surname (see the
      // backend), so pick up whatever it added before the form closes.
      const { individual: refreshed } = await fetchIndividualRelations(treeId, personId);
      setLineageIds(refreshed.lineageIds ?? []);

      if (photoFile) {
        // The rest of the edit is already saved at this point, so a failed
        // upload keeps the form open with the reason rather than closing as
        // if everything went through — re-submitting just retries the photo.
        try {
          const resized = await resizeImage(photoFile, 500, 0.85);
          await uploadPersonPhoto(treeId, personId, resized, photoFile.name);
        } catch (err) {
          setError(t("editPerson.photoUploadFailed", { message: (err as Error).message }));
          return;
        }
      }

      onSaved(personId);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleConfirmDelete() {
    setDeleting(true);
    setError(null);
    try {
      await deleteIndividual(treeId, personId);
      onDeleted();
    } catch (err) {
      setError((err as Error).message);
      setDeleting(false);
    }
  }

  // Same father/mother-aware guess as AddPersonForm — parents[0]/[1] stand
  // in for parent1/parent2 there, since editing has no fixed "which slot"
  // concept, just a list. See surnameSuggestions.ts.
  const surname1Suggestion = surnameSuggestion(parents[0], parents[1], "surname1");
  const surname2Suggestion = surnameSuggestion(parents[0], parents[1], "surname2");

  return (
    <>
    <div className="modal-backdrop" onClick={handleBackdropClick}>
      <form
        className="modal-panel modal-panel-frosted"
        onClick={(e) => e.stopPropagation()}
        onChange={markDirty}
        onSubmit={handleSubmit}
      >
        <div className="person-form-heading">
          <h2 className="person-form-name name-text">
            {[givenNames, surname1].filter(Boolean).join(" ") || t("editPerson.title")}
          </h2>
          <p className="person-form-subtitle">{t("editPerson.title")}</p>
        </div>

        {loading ? (
          <p className="status">{t("common.loading")}</p>
        ) : (
          <>
            <fieldset>
              <legend>{t("editPerson.parentsLegend")}</legend>
              {parents.length === 0 ? (
                <p className="field-hint">{t("editPerson.noParents")}</p>
              ) : (
                <ul className="edit-parents-list">
                  {parents.map((parent) => (
                    <li key={parent.id}>
                      <span>{`${parent.givenNames} ${parent.surname1}`}</span>
                      <button
                        type="button"
                        className="icon-button"
                        onClick={() => handleRemoveParent(parent.id)}
                        aria-label={t("editPerson.removeParent")}
                        title={t("editPerson.removeParent")}
                      >
                        <Trash2Icon size={14} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {parents.length < 2 &&
                (addingParent ? (
                  <PersonPicker
                    treeId={treeId}
                    selectedName={null}
                    onSelect={handleAddParent}
                    excludeIds={[personId, ...parents.map((p) => p.id)]}
                    excludeDescendantsOf={[personId]}
                  />
                ) : (
                  <button type="button" className="union-notes-edit-link" onClick={() => setAddingParent(true)}>
                    {t("editPerson.addParent")}
                  </button>
                ))}
              {parentError && <p className="status status-error">{parentError}</p>}
              {pendingParent && (
                <div className="delete-confirm">
                  <p>
                    {t("relationshipWarning.spouseTitle", {
                      a: `${pendingParent.givenNames} ${pendingParent.surname1}`,
                      b: `${givenNames} ${surname1}`,
                    })}
                  </p>
                  <p>{t("relationshipWarning.spouseBody")}</p>
                  <div className="modal-actions">
                    <button type="button" onClick={() => setPendingParent(null)}>
                      {t("common.cancel")}
                    </button>
                    <button type="button" onClick={() => performAddParent(pendingParent)}>
                      {t("relationshipWarning.confirmAnyway")}
                    </button>
                  </div>
                </div>
              )}
            </fieldset>

            <fieldset>
              <legend>{t("editPerson.partnersLegend")}</legend>
              {partnerships.length === 0 ? (
                <p className="field-hint">{t("editPerson.noPartners")}</p>
              ) : (
                <ul className="edit-parents-list">
                  {partnerships.map(
                    (partnership) =>
                      partnership.partner && (
                        <li key={partnership.familyId}>
                          <span>{`${partnership.partner.givenNames} ${partnership.partner.surname1}`}</span>
                          <button
                            type="button"
                            className="icon-button"
                            onClick={() => setPendingRemovePartner(partnership)}
                            aria-label={t("editPerson.removePartner")}
                            title={t("editPerson.removePartner")}
                          >
                            <Trash2Icon size={14} />
                          </button>
                        </li>
                      ),
                  )}
                </ul>
              )}
              {addingPartner ? (
                <PersonPicker
                  treeId={treeId}
                  selectedName={null}
                  onSelect={handleAddPartner}
                  excludeIds={[personId, ...partnerships.flatMap((p) => (p.partner ? [p.partner.id] : []))]}
                />
              ) : (
                <button type="button" className="union-notes-edit-link" onClick={() => setAddingPartner(true)}>
                  {t("editPerson.addPartner")}
                </button>
              )}
              {partnerError && <p className="status status-error">{partnerError}</p>}
              {pendingRemovePartner && (
                <div className="delete-confirm">
                  <p>{t("editPerson.removePartnerWarning")}</p>
                  <div className="modal-actions">
                    <button type="button" onClick={() => setPendingRemovePartner(null)}>
                      {t("common.cancel")}
                    </button>
                    <button type="button" onClick={() => handleRemovePartner(pendingRemovePartner.familyId)}>
                      {t("editPerson.confirmYes")}
                    </button>
                  </div>
                </div>
              )}
            </fieldset>

            <fieldset>
              <legend>{t("editPerson.childrenLegend")}</legend>
              {children.length === 0 ? (
                <p className="field-hint">{t("editPerson.noChildren")}</p>
              ) : (
                <ul className="edit-parents-list">
                  {children.map((child) => (
                    <li key={child.id}>
                      <span>{`${child.givenNames} ${child.surname1}`}</span>
                      <button
                        type="button"
                        className="icon-button"
                        onClick={() => handleRemoveChild(child.id)}
                        aria-label={t("editPerson.removeChild")}
                        title={t("editPerson.removeChild")}
                      >
                        <Trash2Icon size={14} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {addingChild ? (
                <PersonPicker
                  treeId={treeId}
                  selectedName={null}
                  onSelect={handleAddChild}
                  excludeIds={[personId, ...children.map((c) => c.id)]}
                  excludeAncestorsOf={[personId]}
                />
              ) : (
                <button type="button" className="union-notes-edit-link" onClick={() => setAddingChild(true)}>
                  {t("editPerson.addChild")}
                </button>
              )}
              {childError && <p className="status status-error">{childError}</p>}
              {pendingChild && (
                <div className="delete-confirm">
                  <p>
                    {t("relationshipWarning.spouseTitle", {
                      a: `${pendingChild.givenNames} ${pendingChild.surname1}`,
                      b: `${givenNames} ${surname1}`,
                    })}
                  </p>
                  <p>{t("relationshipWarning.spouseBody")}</p>
                  <div className="modal-actions">
                    <button type="button" onClick={() => setPendingChild(null)}>
                      {t("common.cancel")}
                    </button>
                    <button type="button" onClick={() => performAddChild(pendingChild)}>
                      {t("relationshipWarning.confirmAnyway")}
                    </button>
                  </div>
                </div>
              )}
            </fieldset>

            <fieldset>
              <legend>{t("editPerson.lineagesLegend")}</legend>
              <p className="field-hint">{t("editPerson.lineagesHint")}</p>
              {lineages.length === 0 ? (
                <p className="field-hint">{t("editPerson.noLineages")}</p>
              ) : (
                <>
                  {/* Only the person's own lineage(s) render as chips — a
                      big tree can have many ramas, and showing every single
                      one as its own button (the old design) made this
                      fieldset unusably long. The dropdown below lists just
                      the ones not already assigned. */}
                  <div className="person-lineage-chips">
                    {lineages
                      .filter((lineage) => lineageIds.includes(lineage.id))
                      .map((lineage) => (
                        <button
                          key={lineage.id}
                          type="button"
                          className="person-lineage-chip"
                          onClick={() => toggleLineage(lineage.id)}
                          title={t("editPerson.removeLineage", { name: lineage.name })}
                        >
                          {lineage.name}
                          <span aria-hidden="true">×</span>
                        </button>
                      ))}
                    {lineageIds.length === 0 && (
                      <p className="field-hint">{t("editPerson.noLineagesAssigned")}</p>
                    )}
                  </div>
                  {lineages.some((lineage) => !lineageIds.includes(lineage.id)) && (
                    <select
                      className="person-lineage-add-select"
                      value=""
                      onChange={(e) => {
                        if (e.target.value) toggleLineage(e.target.value);
                      }}
                    >
                      <option value="">{t("editPerson.addExistingLineage")}</option>
                      {lineages
                        .filter((lineage) => !lineageIds.includes(lineage.id))
                        .map((lineage) => (
                          <option key={lineage.id} value={lineage.id}>
                            {lineage.name}
                          </option>
                        ))}
                    </select>
                  )}
                </>
              )}
              {addingLineage ? (
                <div className="field-row">
                  <input
                    type="text"
                    placeholder={t("editPerson.newLineagePlaceholder")}
                    value={newLineageName}
                    onChange={(e) => setNewLineageName(e.target.value)}
                    autoFocus
                  />
                  <button type="button" onClick={handleCreateLineage}>
                    {t("common.save")}
                  </button>
                  <button type="button" onClick={() => { setAddingLineage(false); setNewLineageName(""); }}>
                    {t("common.cancel")}
                  </button>
                </div>
              ) : (
                <button type="button" className="union-notes-edit-link" onClick={() => setAddingLineage(true)}>
                  {t("editPerson.addLineage")}
                </button>
              )}
              {lineageError && <p className="status status-error">{lineageError}</p>}
            </fieldset>

            <fieldset className="person-detail-fieldset">
              <legend>{t("editPerson.personLegend")}</legend>
              <label>{t("personFields.photo")}</label>
              <PhotoDropzone onFile={handlePhotoFile} disabled={convertingPhoto} busyHint={t("personFields.convertingPhoto")} />
              {photoPreview && <img src={photoPreview} alt={t("personFields.photoPreviewAlt")} className="photo-preview" />}
              <label className="unknown-person-toggle">
                <input
                  type="checkbox"
                  checked={isUnknownPerson}
                  onChange={(e) => setIsUnknownPerson(e.target.checked)}
                />
                {t("personFields.unknownToggle")}
              </label>
              <p className="field-hint">{t("personFields.unknownHint")}</p>
              <IOSToggle
                checked={myIdentityPersonId === personId}
                onChange={handleToggleMyIdentity}
                label={t("personFields.thisIsMe")}
                multi
              />
              {identityError && <p className="status status-error">{identityError}</p>}
              <label>
                {t("personFields.givenNames")}
                <input
                  value={givenNames}
                  onChange={(e) => setGivenNames(e.target.value)}
                  disabled={isUnknownPerson}
                  required
                />
              </label>
              <label>
                {t("personFields.surname1")}
                <input
                  value={surname1}
                  onChange={(e) => setSurname1(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !surname1.trim() && surname1Suggestion) {
                      e.preventDefault();
                      setSurname1(surname1Suggestion);
                    }
                  }}
                  disabled={isUnknownPerson}
                  required
                />
                {!surname1.trim() && surname1Suggestion && (
                  <SurnameSuggestion suggestion={surname1Suggestion} onAccept={() => setSurname1(surname1Suggestion)} />
                )}
              </label>
              <label>
                {t("personFields.surname2")}
                <input
                  value={surname2}
                  onChange={(e) => setSurname2(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !surname2.trim() && surname2Suggestion) {
                      e.preventDefault();
                      setSurname2(surname2Suggestion);
                    }
                  }}
                />
                {!surname2.trim() && surname2Suggestion && (
                  <SurnameSuggestion suggestion={surname2Suggestion} onAccept={() => setSurname2(surname2Suggestion)} />
                )}
              </label>
              <label>
                {t("personFields.surname1BirthName")}
                <input
                  placeholder={t("personFields.surname1BirthNamePlaceholder")}
                  value={surname1BirthName}
                  onChange={(e) => setSurname1BirthName(e.target.value)}
                />
              </label>
              <label>
                {t("personFields.alias")}
                <input
                  placeholder={t("personFields.aliasPlaceholder")}
                  value={alias}
                  onChange={(e) => setAlias(e.target.value)}
                />
              </label>
              <IOSToggle
                checked={hasTitles}
                onChange={() => {
                  if (!hasTitles && titles.length === 0) setTitles([emptyTitleDraft(true)]);
                  setHasTitles(!hasTitles);
                }}
                label={t("titles.toggle")}
                multi
              />
              {hasTitles && (
                <>
                  <p className="field-hint">{t("titles.hint")}</p>
                  <TitlesEditor titles={titles} onChange={setTitles} />
                </>
              )}
              <label>
                {t("personFields.sex")}
                <select value={sex} onChange={(e) => setSex(e.target.value as Sex)}>
                  <option value="UNKNOWN">{t("personFields.sexUnknown")}</option>
                  <option value="MALE">{t("personFields.sexMale")}</option>
                  <option value="FEMALE">{t("personFields.sexFemale")}</option>
                </select>
              </label>
              <label>
                {t("personFields.birthDate")}
                <div className="field-row">
                  <input type="date" value={birthDateValue} onChange={(e) => setBirthDateValue(e.target.value)} />
                  <select
                    value={birthDatePrecision}
                    onChange={(e) => setBirthDatePrecision(e.target.value as DatePrecision)}
                  >
                    <option value="EXACT">{t("datePrecision.EXACT")}</option>
                    <option value="ABOUT">{t("datePrecision.ABOUT")}</option>
                    <option value="BEFORE">{t("datePrecision.BEFORE")}</option>
                    <option value="AFTER">{t("datePrecision.AFTER")}</option>
                  </select>
                </div>
                <p className="field-hint">{t("personFields.dateValueHint")}</p>
                <input
                  type="text"
                  placeholder={t("personFields.birthDatePlaceholder")}
                  value={birthDateText}
                  onChange={(e) => setBirthDateText(e.target.value)}
                />
              </label>
              <label>
                {t("personFields.birthPlace")}
                <PlaceInput
                  treeId={treeId}
                  placeholder={t("personFields.placePlaceholder")}
                  value={birthPlace}
                  onChange={setBirthPlace}
                />
              </label>
              <label>
                {t("personFields.deathDate")}
                <div className="field-row">
                  <input type="date" value={deathDateValue} onChange={(e) => setDeathDateValue(e.target.value)} />
                  <select
                    value={deathDatePrecision}
                    onChange={(e) => setDeathDatePrecision(e.target.value as DatePrecision)}
                  >
                    <option value="EXACT">{t("datePrecision.EXACT")}</option>
                    <option value="ABOUT">{t("datePrecision.ABOUT")}</option>
                    <option value="BEFORE">{t("datePrecision.BEFORE")}</option>
                    <option value="AFTER">{t("datePrecision.AFTER")}</option>
                  </select>
                </div>
                <p className="field-hint">{t("personFields.dateValueHint")}</p>
                <input
                  type="text"
                  placeholder={t("personFields.deathDatePlaceholder")}
                  value={deathDateText}
                  onChange={(e) => setDeathDateText(e.target.value)}
                />
              </label>
              <label>
                {t("personFields.deathPlace")}
                <PlaceInput
                  treeId={treeId}
                  placeholder={t("personFields.placePlaceholder")}
                  value={deathPlace}
                  onChange={setDeathPlace}
                />
              </label>
              <label>
                {t("personFields.notes")}
                <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
              </label>
              <label>
                {t("personFields.biography")}
                <textarea
                  placeholder={t("personFields.biographyPlaceholder")}
                  value={biography}
                  onChange={(e) => setBiography(e.target.value)}
                  rows={4}
                />
              </label>
            </fieldset>

            <fieldset>
              <legend>{t("media.photosLegend")}</legend>
              <PersonMediaTab treeId={treeId} personId={personId} type="PHOTO" />
            </fieldset>

            <fieldset>
              <legend>{t("media.documentsLegend")}</legend>
              <PersonMediaTab treeId={treeId} personId={personId} type="DOCUMENT" />
            </fieldset>

            {error && <p className="status status-error">{error}</p>}

            <div className="modal-actions">
              <button type="button" onClick={onClose} disabled={submitting || deleting}>
                {t("common.cancel")}
              </button>
              <button type="submit" disabled={submitting || deleting}>
                {submitting ? t("common.saving") : t("common.save")}
              </button>
            </div>

            <div className="danger-zone">
              {!confirmingDelete ? (
                <button
                  type="button"
                  className="delete-button"
                  onClick={() => setConfirmingDelete(true)}
                  disabled={submitting || deleting}
                >
                  {t("editPerson.deletePerson")}
                </button>
              ) : (
                <div className="delete-confirm">
                  <p>
                    <Trans
                      i18nKey="editPerson.confirmDelete"
                      values={{ name: `${givenNames} ${surname1}` }}
                      components={{ 1: <strong /> }}
                    />
                  </p>
                  <div className="modal-actions">
                    <button
                      type="button"
                      onClick={() => setConfirmingDelete(false)}
                      disabled={deleting}
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="button"
                      className="delete-button"
                      onClick={handleConfirmDelete}
                      disabled={deleting}
                    >
                      {deleting ? t("editPerson.deleting") : t("editPerson.confirmYes")}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </form>
    </div>
    {cropSource && <PhotoCropModal file={cropSource} onCropped={handlePhotoCropped} onCancel={() => setCropSource(null)} />}
    </>
  );
}
