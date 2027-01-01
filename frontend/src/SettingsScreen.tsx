import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { mediaUrl, updateProfile, uploadUserAvatar } from "./api";
import { useAuth } from "./AuthContext";
import { convertHeicIfNeeded } from "./heic";
import { resizeImage } from "./media";
import i18n, { SUPPORTED_LANGUAGES, type SupportedLanguage } from "./i18n";
import { getPalette, getTheme, PALETTES, setPalette as persistPalette, setTheme as persistTheme, type Palette, type Theme } from "./theme";
import { getDefaultOrientation, setDefaultOrientation, type TreeOrientation } from "./preferences";
import PhotoCropModal from "./PhotoCropModal";
import PhotoDropzone from "./PhotoDropzone";
import IOSToggle from "./IOSToggle";
import { ArrowLeftIcon, UserIcon } from "./Icons";

// Native, untranslated names — same as LanguageSwitcher.
const LANGUAGE_LABEL: Record<SupportedLanguage, string> = {
  es: "Español",
  en: "English",
  pl: "Polski",
};

// Each palette's own background, main, secondary and accent colors, per
// mode, for its swatch. Written out here rather than read from palettes.css
// because a swatch has to show a palette that isn't the one applied; keep
// them in step with palettes.css.
const PALETTE_PREVIEW: Record<Palette, Record<Theme, [string, string, string, string]>> = {
  forest: { light: ["#faf6ef", "#1b4332", "#74a892", "#8a642a"], dark: ["#18130e", "#cfe3d8", "#74a892", "#d9b06a"] },
  slate: { light: ["#f3f5f7", "#1f3a52", "#7f9bb3", "#9a5b34"], dark: ["#11161c", "#d3e0ec", "#7f9bb3", "#e3a474"] },
  burgundy: { light: ["#f8f2ef", "#5a1f2b", "#b57f88", "#8a642a"], dark: ["#170e10", "#f0d8dc", "#b57f88", "#d9b06a"] },
  sepia: { light: ["#f4ede1", "#4a3424", "#a8896a", "#8f4f2a"], dark: ["#15100b", "#ecdcc4", "#a8896a", "#dc9a6c"] },
  vintage: { light: ["#faf2d9", "#46433b", "#aea897", "#7f6d36"], dark: ["#1a1812", "#f3ead0", "#aea897", "#fadf8f"] },
};

export default function SettingsScreen() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { user, setUser, logout } = useAuth();

  const [cropSource, setCropSource] = useState<File | null>(null);
  const [convertingPhoto, setConvertingPhoto] = useState(false);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);

  const [name, setName] = useState(user?.name ?? "");
  const [savingName, setSavingName] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);

  const [language, setLanguage] = useState<SupportedLanguage>(i18n.language as SupportedLanguage);
  const [theme, setThemeState] = useState<Theme>(getTheme());
  const [palette, setPaletteState] = useState<Palette>(getPalette());
  const [orientation, setOrientationState] = useState<TreeOrientation>(getDefaultOrientation());

  async function handleAvatarFile(file: File) {
    setConvertingPhoto(true);
    setAvatarError(null);
    try {
      setCropSource(await convertHeicIfNeeded(file));
    } catch {
      setAvatarError(t("personFields.heicError"));
    } finally {
      setConvertingPhoto(false);
    }
  }

  async function handleAvatarCropped(cropped: File) {
    setCropSource(null);
    setUploadingAvatar(true);
    setAvatarError(null);
    try {
      const resized = await resizeImage(cropped, 500, 0.85);
      const updated = await uploadUserAvatar(resized, cropped.name);
      setUser(updated);
    } catch (err) {
      setAvatarError((err as Error).message);
    } finally {
      setUploadingAvatar(false);
    }
  }

  async function handleSaveName(event: React.FormEvent) {
    event.preventDefault();
    setSavingName(true);
    setNameError(null);
    try {
      const updated = await updateProfile(name.trim());
      setUser(updated);
    } catch (err) {
      setNameError((err as Error).message);
    } finally {
      setSavingName(false);
    }
  }

  function handleLanguageChange(lang: SupportedLanguage) {
    i18n.changeLanguage(lang);
    setLanguage(lang);
  }

  function handleThemeChange(next: Theme) {
    persistTheme(next);
    setThemeState(next);
  }

  function handlePaletteChange(next: Palette) {
    persistPalette(next);
    setPaletteState(next);
  }

  function handleOrientationChange(next: TreeOrientation) {
    setDefaultOrientation(next);
    setOrientationState(next);
  }

  const nameDirty = name.trim() !== (user?.name ?? "");

  return (
    <div className="home-screen">
      <header className="home-header">
        <div className="home-brand">
          <button type="button" className="icon-button" onClick={() => navigate("/")} aria-label={t("app.back")} title={t("app.back")}>
            <ArrowLeftIcon />
          </button>
          <div>
            <p className="home-brand-name">FamilySeed</p>
            <h1>{t("settings.title")}</h1>
          </div>
        </div>
      </header>

      <div className="settings-sections">
        <fieldset className="settings-section">
          <legend>{t("settings.avatarLegend")}</legend>
          <div className="settings-avatar-row">
            {user?.avatarUrl ? (
              <img src={mediaUrl(user.avatarUrl)} alt="" className="settings-avatar-preview" />
            ) : (
              <div className="settings-avatar-preview settings-avatar-placeholder">
                <UserIcon size={40} />
              </div>
            )}
            <div className="settings-avatar-dropzone">
              <PhotoDropzone
                onFile={handleAvatarFile}
                disabled={convertingPhoto || uploadingAvatar}
                busyHint={convertingPhoto ? t("personFields.convertingPhoto") : uploadingAvatar ? t("settings.uploadingAvatar") : undefined}
              />
            </div>
          </div>
          {avatarError && <p className="status status-error">{avatarError}</p>}
        </fieldset>

        <fieldset className="settings-section">
          <legend>{t("settings.nameLegend")}</legend>
          <form onSubmit={handleSaveName} className="settings-name-form">
            <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder={user?.email ?? ""} />
            {nameDirty && (
              <button type="submit" disabled={savingName}>
                {t("common.save")}
              </button>
            )}
          </form>
          {nameError && <p className="status status-error">{nameError}</p>}
        </fieldset>

        <fieldset className="settings-section">
          <legend>{t("settings.languageLegend")}</legend>
          {SUPPORTED_LANGUAGES.map((lang) => (
            <IOSToggle key={lang} checked={language === lang} onChange={() => handleLanguageChange(lang)} label={LANGUAGE_LABEL[lang]} />
          ))}
        </fieldset>

        <fieldset className="settings-section">
          <legend>{t("settings.themeLegend")}</legend>
          <IOSToggle checked={theme === "light"} onChange={() => handleThemeChange("light")} label={t("settings.themeLight")} />
          <IOSToggle checked={theme === "dark"} onChange={() => handleThemeChange("dark")} label={t("settings.themeDark")} />
        </fieldset>

        <fieldset className="settings-section">
          <legend>{t("settings.paletteLegend")}</legend>
          <div className="palette-options" role="radiogroup" aria-label={t("settings.paletteLegend")}>
            {PALETTES.map((id) => {
              const [bg, main, secondary, accent] = PALETTE_PREVIEW[id][theme];
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={palette === id}
                  className={`palette-option${palette === id ? " palette-option-selected" : ""}`}
                  onClick={() => handlePaletteChange(id)}
                >
                  <span className="palette-swatch" style={{ background: bg }} aria-hidden="true">
                    {[main, secondary, accent].map((color, i) => (
                      <span key={i} className="palette-swatch-dot" style={{ background: color }} />
                    ))}
                  </span>
                  <span className="palette-option-name">{t(`settings.palette.${id}`)}</span>
                </button>
              );
            })}
          </div>
        </fieldset>

        <fieldset className="settings-section">
          <legend>{t("settings.orientationLegend")}</legend>
          <IOSToggle
            checked={orientation === "vertical"}
            onChange={() => handleOrientationChange("vertical")}
            label={t("settings.orientationVertical")}
          />
          <IOSToggle
            checked={orientation === "horizontal"}
            onChange={() => handleOrientationChange("horizontal")}
            label={t("settings.orientationHorizontal")}
          />
        </fieldset>

        <div className="settings-logout-row">
          <button type="button" className="delete-button" onClick={() => logout()}>
            {t("auth.logout")}
          </button>
        </div>
      </div>

      {cropSource && <PhotoCropModal file={cropSource} onCropped={handleAvatarCropped} onCancel={() => setCropSource(null)} />}
    </div>
  );
}
