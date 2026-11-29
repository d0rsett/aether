import { useState, useEffect, useLayoutEffect } from "react";
import {
  readTypography,
  typographyKey,
  type Typography,
} from "../workspace/typography";
import {
  readTheme,
  resolveTheme,
  themeKey,
  readPalette,
  parsePalette,
  paletteKey,
  densityKey,
  dividerKey,
  readDividerWidth,
  readDensity,
  type Density,
} from "../workspace/theme";
import {
  resolveCodeAppearance,
  type Preferences,
} from "../workspace/preferences";
import { t } from "../i18n";
export function useAppearance(
  preferences: Preferences,
  onError: (message: string) => void,
) {
  const [typography, setTypography] = useState(readTypography);
  const changeTypography = (next: Typography) => {
    setTypography(next);
    try {
      localStorage.setItem(typographyKey, JSON.stringify(next));
    } catch {
      onError(
        t(
          "Не удалось сохранить параметры текста. Изменения действуют до закрытия приложения.",
        ),
      );
    }
  };
  const [themePreference, setTheme] = useState(readTheme);
  const [palette, setPaletteColor] = useState(readPalette);
  const [density, setDensity] = useState(readDensity);
  const [dividerWidth, setDividerWidth] = useState(readDividerWidth);
  const changeDividerWidth = (next: number) => {
    if (![1, 2, 3].includes(next)) return;
    setDividerWidth(next);
    try {
      localStorage.setItem(dividerKey, String(next));
    } catch {
      onError(
        t(
          "Не удалось сохранить толщину разделителей. Изменения действуют до закрытия приложения.",
        ),
      );
    }
  };
  useLayoutEffect(() => {
    document.documentElement.style.setProperty(
      "--workspace-divider-width",
      `${dividerWidth}px`,
    );
  }, [dividerWidth]);
  const changeDensity = (next: Density) => {
    setDensity(next);
    try {
      localStorage.setItem(densityKey, next);
    } catch {
      onError(
        t(
          "Не удалось сохранить плотность интерфейса. Изменения действуют до закрытия приложения.",
        ),
      );
    }
  };
  useLayoutEffect(() => {
    document.documentElement.dataset.density = density;
  }, [density]);
  const changePalette = (value: string | null) => {
    const next = parsePalette(value);
    setPaletteColor(next);
    try {
      if (next) localStorage.setItem(paletteKey, next);
      else localStorage.removeItem(paletteKey);
    } catch {
      onError(
        t(
          "Не удалось сохранить цветовую гамму. Изменения действуют до закрытия приложения.",
        ),
      );
    }
  };
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (palette) {
      root.style.setProperty("--palette-color", palette);
      root.dataset.palette = "custom";
    } else {
      root.style.removeProperty("--palette-color");
      delete root.dataset.palette;
    }
  }, [palette]);
  const [systemLight, setSystemLight] = useState(
    () => window.matchMedia?.("(prefers-color-scheme: light)").matches ?? false,
  );
  const theme = resolveTheme(themePreference, systemLight);
  useLayoutEffect(() => {
    const scheme = window.matchMedia?.("(prefers-color-scheme: light)");
    if (!scheme) return;
    const update = () => setSystemLight(scheme.matches);
    scheme.addEventListener("change", update);
    update();
    return () => scheme.removeEventListener("change", update);
  }, []);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.toggleAttribute(
      "data-code-highlighting-off",
      !preferences.codeHighlighting,
    );
    return () => root.removeAttribute("data-code-highlighting-off");
  }, [preferences.codeHighlighting]);
  useLayoutEffect(() => {
    const root = document.documentElement;
    const code = resolveCodeAppearance(
      preferences.codePalette,
      preferences.codeBackground,
      palette,
    );
    root.dataset.codePalette = code.palette;
    if (code.tint) root.style.setProperty("--code-tint", code.tint);
    root.toggleAttribute("data-code-background", Boolean(code.tint));
    return () => {
      delete root.dataset.codePalette;
      root.style.removeProperty("--code-tint");
      root.removeAttribute("data-code-background");
    };
  }, [preferences.codePalette, preferences.codeBackground, palette]);
  useEffect(() => {
    try {
      localStorage.setItem(themeKey, themePreference);
    } catch {
      /* Theme remains usable without persistence. */
    }
  }, [themePreference]);
  return {
    typography,
    changeTypography,
    themePreference,
    setTheme,
    palette,
    changePalette,
    density,
    changeDensity,
    dividerWidth,
    changeDividerWidth,
    theme,
  };
}
