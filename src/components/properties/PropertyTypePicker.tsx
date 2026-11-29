import { t, useLocale } from "../../i18n";
import {
  CalendarClock,
  CalendarDays,
  CheckSquare,
  Hash,
  List,
  Type,
} from "lucide-react";
import { useContextMenu } from "../ContextMenu";
import { type PropertyType } from "../../editor/properties";
const choices: {
  value: PropertyType;
  label: string;
}[] = [
  { value: "text", label: "Текст" },
  { value: "list", label: "Список" },
  { value: "number", label: "Число" },
  { value: "date", label: "Дата" },
  { value: "datetime", label: "Дата и время" },
  { value: "checkbox", label: "Флажок" },
];
export function PropertyTypePicker({
  type,
  label,
  locked = false,
  onSelect,
}: {
  type: PropertyType;
  label: string;
  locked?: boolean;
  onSelect: (type: PropertyType) => void;
}) {
  useLocale();
  const menu = useContextMenu();
  const icon = {
    text: Type,
    list: List,
    number: Hash,
    date: CalendarDays,
    datetime: CalendarClock,
    checkbox: CheckSquare,
  }[type];
  const Icon = icon;
  const current = t(
    choices.find((choice) => choice.value === type)?.label ?? "Текст",
  );
  return (
    <>
      <button
        type="button"
        className="inline-property-type"
        aria-label={label}
        title={
          locked ? t`${current} · встроенное свойство` : t`Тип: ${current}`
        }
        aria-haspopup="menu"
        onClick={(event) =>
          menu.show(
            event,
            label,
            choices.map((choice, index) => ({
              label: t(choice.label),
              icon: (() => {
                const ChoiceIcon = {
                  text: Type,
                  list: List,
                  number: Hash,
                  date: CalendarDays,
                  datetime: CalendarClock,
                  checkbox: CheckSquare,
                }[choice.value];
                return <ChoiceIcon size={15} aria-hidden="true" />;
              })(),
              heading:
                index === 0
                  ? locked
                    ? t("Тип встроенного свойства")
                    : t("Тип для всего хранилища")
                  : undefined,
              checked: choice.value === type,
              disabled: locked && choice.value !== type,
              run: () => {
                if (!locked && choice.value !== type) onSelect(choice.value);
              },
            })),
          )
        }
      >
        <Icon size={15} aria-hidden="true" />
      </button>
      {menu.menu}
    </>
  );
}
