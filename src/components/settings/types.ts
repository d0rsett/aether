import { type Typography } from "../../workspace/typography";
import { type Density, type ThemePreference } from "../../workspace/theme";
import { type Preferences } from "../../workspace/preferences";
import { type Shortcuts } from "../../workspace/shortcuts";
import { type Locale } from "../../i18n";

export interface SettingsProps {
  vaultId?: string;
  shortcuts?: Shortcuts;
  onShortcuts?: (shortcuts: Shortcuts) => void;
  preferences?: Preferences;
  onPreferences?: (preferences: Preferences) => void;
  startupNote?: string;
  activeNote?: string;
  setStartupNote?: (path: string) => void;
  dividerWidth?: number;
  setDividerWidth?: (width: number) => void;
  density?: Density;
  setDensity?: (density: Density) => void;
  palette?: string | null;
  setPaletteColor?: (color: string | null) => void;
  typography?: Typography;
  setTypography?: (value: Typography) => void;
  commands?: { title: string; shortcut: string }[];
  theme: ThemePreference;
  setTheme: (value: ThemePreference) => void;
  locale: Locale;
  setLanguage: (value: Locale) => void;
  formatting: boolean;
  setFormatting: (value: boolean) => void;
  lineNumbers: boolean;
  setLineNumbers: (value: boolean) => void;
  lineWrapping: boolean;
  setLineWrapping: (value: boolean) => void;
  onClose: () => void;
}
