import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App.js";
import { useOfficeStore } from "./store.js";

vi.mock("./office/OfficeScene.js", () => ({
  OfficeScene: ({ darkTheme }: { darkTheme: boolean }) => (
    <div data-testid="office-theme">{darkTheme ? "dark" : "light"}</div>
  ),
}));
vi.mock("socket.io-client", () => ({
  io: () => ({ on: vi.fn(), disconnect: vi.fn() }),
}));

let systemDark = false;
let onSystemChange: ((event: { matches: boolean }) => void) | undefined;

beforeEach(() => {
  systemDark = false;
  onSystemChange = undefined;
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("color-scheme") && systemDark,
    addEventListener: (_event: string, listener: (event: { matches: boolean }) => void) => {
      if (query.includes("color-scheme")) onSystemChange = listener;
    },
    removeEventListener: vi.fn(),
  }));
  useOfficeStore.setState({
    theme: "system",
    agents: [],
    desks: [],
    listMode: false,
    refresh: vi.fn().mockResolvedValue(undefined),
    refreshUsage: vi.fn().mockResolvedValue(undefined),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

async function renderApp() {
  const result = render(<App />);
  await act(async () => {});
  return result;
}

it("switches and persists the theme across reloads, including the 3D office", async () => {
  const { unmount } = await renderApp();
  expect(document.documentElement).toHaveAttribute("data-theme", "light");
  fireEvent.click(screen.getByRole("button", { name: "Switch to dark mode" }));
  expect(document.documentElement).toHaveAttribute("data-theme", "dark");
  expect(screen.getByTestId("office-theme")).toHaveTextContent("dark");
  expect(JSON.parse(localStorage.getItem("agent-office-display")!).state.theme).toBe("dark");
  unmount();

  useOfficeStore.setState({ theme: "system" });
  localStorage.setItem(
    "agent-office-display",
    JSON.stringify({ state: { theme: "dark" }, version: 0 }),
  );
  await act(async () => useOfficeStore.persist.rehydrate());
  await renderApp();
  expect(document.documentElement).toHaveAttribute("data-theme", "dark");
  fireEvent.click(screen.getByRole("button", { name: "Switch to light mode" }));
  expect(screen.getByTestId("office-theme")).toHaveTextContent("light");
});

it("follows system changes when selected and lets an explicit choice override them", async () => {
  await renderApp();
  act(() => onSystemChange?.({ matches: true }));
  expect(document.documentElement).toHaveAttribute("data-theme", "dark");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Settings" })));
  fireEvent.change(screen.getByLabelText("Theme"), { target: { value: "light" } });
  expect(document.documentElement).toHaveAttribute("data-theme", "light");
  act(() => onSystemChange?.({ matches: true }));
  expect(document.documentElement).toHaveAttribute("data-theme", "light");
  fireEvent.change(screen.getByLabelText("Theme"), { target: { value: "system" } });
  await waitFor(() => expect(document.documentElement).toHaveAttribute("data-theme", "dark"));
});

it("retains the existing report theme URL override until the user chooses a theme", async () => {
  window.history.replaceState(null, "", "/?scoutTheme=dark");
  await renderApp();
  expect(document.documentElement).toHaveAttribute("data-theme", "dark");
  fireEvent.click(screen.getByRole("button", { name: "Switch to light mode" }));
  expect(document.documentElement).toHaveAttribute("data-theme", "light");
  expect(useOfficeStore.getState().theme).toBe("light");
});
