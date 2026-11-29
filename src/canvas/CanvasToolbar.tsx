import {
  StickyNote,
  FilePlus2,
  Link2,
  Group,
  Settings2,
  Undo2,
  Redo2,
  Plus,
  Minus,
  Maximize,
} from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import { t, useLocale } from "../i18n";
interface Props {
  canAddFiles: boolean;
  canAddUrl: boolean;
  onAddCard: () => void;
  onAddFile: () => void;
  onAddUrl: () => void;
  onAddGroup: () => void;
  settings: boolean;
  setSettings: Dispatch<SetStateAction<boolean>>;
  gridSnap: boolean;
  setGridSnap: (value: boolean) => void;
  objectSnap: boolean;
  setObjectSnap: (value: boolean) => void;
  canUndo: boolean;
  canRedo: boolean;
  stepHistory: (redo: boolean) => void;
  zoom: (factor: number) => void;
  fit: () => void;
}
export function CanvasToolbar({
  canAddFiles,
  canAddUrl,
  onAddCard,
  onAddFile,
  onAddUrl,
  onAddGroup,
  settings,
  setSettings,
  gridSnap,
  setGridSnap,
  objectSnap,
  setObjectSnap,
  canUndo,
  canRedo,
  stepHistory,
  zoom,
  fit,
}: Props) {
  useLocale();
  return (
    <>
      <div
        className="canvas-controls canvas-add"
        role="group"
        aria-label={t("Добавить на доску")}
      >
        <button
          type="button"
          className="icon-button"
          aria-label={t("Добавить карточку")}
          data-tooltip={t("Добавить карточку")}
          onClick={onAddCard}
        >
          <StickyNote size={17} />
        </button>
        {canAddFiles && (
          <button
            type="button"
            className="icon-button"
            aria-label={t("Добавить файл")}
            data-tooltip={t("Добавить файл")}
            onClick={onAddFile}
          >
            <FilePlus2 size={17} />
          </button>
        )}
        {canAddUrl && (
          <button
            type="button"
            className="icon-button"
            aria-label={t("Добавить веб-страницу")}
            data-tooltip={t("Добавить веб-страницу")}
            onClick={onAddUrl}
          >
            <Link2 size={17} />
          </button>
        )}
        <button
          type="button"
          className="icon-button"
          aria-label={t("Создать группу")}
          data-tooltip={t("Создать группу")}
          onClick={onAddGroup}
        >
          <Group size={17} />
        </button>
      </div>
      {settings && (
        <div className="canvas-controls canvas-settings">
          <label>
            <input
              type="checkbox"
              checked={gridSnap}
              onChange={(event) => setGridSnap(event.currentTarget.checked)}
            />
            {t("Привязка к сетке")}
          </label>
          <label>
            <input
              type="checkbox"
              checked={objectSnap}
              onChange={(event) => setObjectSnap(event.currentTarget.checked)}
            />
            {t("Привязка к карточкам")}
          </label>
        </div>
      )}
      <div className="canvas-controls canvas-zoom">
        <button
          type="button"
          aria-label={t("Настройки доски")}
          aria-expanded={settings}
          onClick={() => setSettings((value) => !value)}
        >
          <Settings2 size={16} />
        </button>
        <button
          type="button"
          aria-label={t("Отменить")}
          disabled={!canUndo}
          onClick={() => stepHistory(false)}
        >
          <Undo2 size={16} />
        </button>
        <button
          type="button"
          aria-label={t("Повторить")}
          disabled={!canRedo}
          onClick={() => stepHistory(true)}
        >
          <Redo2 size={16} />
        </button>
        <button
          type="button"
          aria-label={t("Приблизить")}
          onClick={() => zoom(1.25)}
        >
          <Plus size={16} />
        </button>
        <button
          type="button"
          aria-label={t("Отдалить")}
          onClick={() => zoom(0.8)}
        >
          <Minus size={16} />
        </button>
        <button
          type="button"
          aria-label={t("Показать всю доску")}
          onClick={fit}
        >
          <Maximize size={16} />
        </button>
      </div>
    </>
  );
}
