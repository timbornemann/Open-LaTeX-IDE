import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { ComponentCatalog } from "../ComponentCatalog";

it("shows shared busy, empty, pressed, focus and reduced-motion states in both UI languages", () => {
  render(<ComponentCatalog />);
  expect(screen.getByText("No results")).toBeInTheDocument();
  expect(screen.getByText("Loading").closest('[aria-busy="true"]')).toBeTruthy();
  const pressed = screen.getByRole("button", { name: "Auto-save" });
  expect(pressed).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(pressed);
  expect(pressed).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Keyboard shortcuts" })).toHaveClass("catalog-focus-example");
  fireEvent.click(screen.getByRole("checkbox", { name: "Reduce motion" }));
  expect(document.documentElement.dataset.reduceMotion).toBe("true");
  fireEvent.change(screen.getByRole("combobox", { name: "Language" }), { target: { value: "de" } });
  expect(screen.getByRole("checkbox", { name: "Bewegung reduzieren" })).toBeInTheDocument();
});
