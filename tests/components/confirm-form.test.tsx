import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConfirmForm } from "@/components/billing/confirm-form";

const setup = (action = vi.fn<(formData: FormData) => Promise<void>>(async () => {})) => {
  render(<ConfirmForm action={action} shopDomain="a.myshopify.com" label="Cancel plan" question="Cancel your plan? It ends now." keepLabel="Keep plan" />);
  return action;
};
const button = (name: string) => screen.getByRole("button", { name });

describe("ConfirmForm", () => {
  it("asks first: nothing is sent until the action is chosen a second time", async () => {
    const action = setup();
    expect(screen.queryByText(/Cancel your plan/)).toBeNull();
    fireEvent.click(button("Cancel plan"));
    expect(action).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Cancel your plan? It ends now." })).toBeTruthy();
    await act(async () => void fireEvent.click(button("Cancel plan")));
    expect(action).toHaveBeenCalledTimes(1);
    expect(action.mock.calls[0]![0].get("shop")).toBe("a.myshopify.com");
  });

  it("moves focus to the safe choice, and back to the control when it closes", () => {
    const action = setup();
    fireEvent.click(button("Cancel plan"));
    expect(document.activeElement).toBe(button("Keep plan"));
    fireEvent.click(button("Keep plan"));
    expect(screen.queryByRole("group")).toBeNull();
    expect(document.activeElement).toBe(button("Cancel plan"));
    // Escape closes it too.
    fireEvent.click(button("Cancel plan"));
    fireEvent.keyDown(button("Keep plan"), { key: "Escape" });
    expect(screen.queryByRole("group")).toBeNull();
    expect(document.activeElement).toBe(button("Cancel plan"));
    expect(action).not.toHaveBeenCalled();
  });
});
