import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  PreferenceSelect,
  Row,
} from "../src/components/settings/SettingsControls";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("keeps a newly opened menu during a pending scroll and dismisses it when its anchor moves", async () => {
  const change = vi.fn();
  render(
    <Row label="Выбрать из недавних" description="">
      <PreferenceSelect
        label="Выбрать из недавних"
        value="first"
        options={[
          ["first", "Первая"],
          ["second", "Вторая"],
        ]}
        onChange={change}
      />
    </Row>,
  );
  const trigger = screen.getByRole("button", { name: "Выбрать из недавних" });
  let top = 100;
  vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(100, top, 200, 34),
  );
  await userEvent.click(trigger);
  fireEvent.scroll(document);
  expect(screen.getByRole("listbox")).toBeTruthy();
  await userEvent.click(screen.getByRole("option", { name: "Вторая" }));
  expect(change).toHaveBeenCalledWith("second");
  await userEvent.click(trigger);
  top = 50;
  fireEvent.scroll(document);
  expect(screen.queryByRole("listbox")).toBeNull();
});
