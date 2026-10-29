import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { NewProjectDialog } from "../NewProjectDialog";

describe("new project submission", () => {
  it("stays blocked after a dialog remount while the app owns a pending create", () => {
    const onCreate = vi.fn(async () => {});
    render(
      <NewProjectDialog
        language="de"
        parentPath="C:\\Dokumente"
        projectName="Projekt"
        template="article"
        busyExternally
        onParentPath={vi.fn(async () => {})}
        onProjectName={vi.fn()}
        onTemplate={vi.fn()}
        onCreate={onCreate}
        onError={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Projekt wird erstellt…" }),
    ).toBeDisabled();
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("permits one pending create, shows busy state, and retains the form after an error", async () => {
    let rejectCreate!: (reason: unknown) => void;
    const onCreate = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectCreate = reject;
        }),
    );
    const onError = vi.fn();
    render(
      <NewProjectDialog
        language="en"
        parentPath="C:\\Documents"
        projectName="Thesis draft"
        template="article"
        onParentPath={vi.fn()}
        onProjectName={vi.fn()}
        onTemplate={vi.fn()}
        onCreate={onCreate}
        onError={onError}
        onClose={vi.fn()}
      />,
    );
    const submit = screen.getByRole("button", { name: "New project" });
    act(() => {
      fireEvent.click(submit);
      fireEvent.click(submit);
    });
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Creating project…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Open folder" })).toBeDisabled();
    expect(screen.getByRole("textbox", { name: "New project" })).toHaveValue(
      "Thesis draft",
    );
    await act(async () => rejectCreate(new Error("disk denied")));
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "New project" })).toBeEnabled();
    expect(screen.getByRole("textbox", { name: "New project" })).toHaveValue(
      "Thesis draft",
    );
  });
});
