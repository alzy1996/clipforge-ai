import { describe, expect, it } from "vitest";
import { MENU_EDGE, MENU_GAP, menuPosition } from "./menuPosition";

// A 44-px "…" button near the end of a Home row, as measured in the app at 1280×800.
const BTN = { top: 389, bottom: 433, left: 1072, right: 1116, width: 44 };
const VIEW = { width: 1280, height: 800 };

describe("menuPosition", () => {
  it("opens under the button, aligned to its end (the app, no zoom)", () => {
    const p = menuPosition({ rect: BTN, layoutWidth: 44, view: VIEW, menuHeight: 54, rtl: false });
    expect(p).toEqual({ top: 433 + MENU_GAP, bottom: undefined, left: undefined, right: 1280 - 1116 });
  });

  it("aligns to the button's left edge in Arabic", () => {
    const p = menuPosition({ rect: BTN, layoutWidth: 44, view: VIEW, menuHeight: 54, rtl: true });
    expect(p).toMatchObject({ top: 437, left: 1072, right: undefined });
  });

  it("opens above the button when there is no room below", () => {
    const low = { ...BTN, top: 740, bottom: 784 };
    const p = menuPosition({ rect: low, layoutWidth: 44, view: VIEW, menuHeight: 54, rtl: false });
    expect(p).toMatchObject({ top: undefined, bottom: 800 - 740 + MENU_GAP });
  });

  it("works in CSS pixels when the page is zoomed (the browser demo at 700 px wide)", () => {
    // Measured in Chromium with html zoom 0.546875: the same button is 24 screen px wide.
    const z = 700 / 1280;
    const zoomed = { top: BTN.top * z, bottom: BTN.bottom * z, left: BTN.left * z, right: BTN.right * z, width: 44 * z };
    const p = menuPosition({ rect: zoomed, layoutWidth: 44, view: { width: 700, height: 900 }, menuHeight: 54, rtl: false });
    expect(p.top).toBeCloseTo(433 + MENU_GAP, 6);
    expect(p.right).toBeCloseTo(1280 - 1116, 6);
  });

  it("keeps the menu inside the window and survives a button that is not laid out", () => {
    const edge = { top: 10, bottom: 54, left: 2, right: 46, width: 44 };
    expect(menuPosition({ rect: edge, layoutWidth: 44, view: VIEW, menuHeight: 54, rtl: true }).left).toBe(MENU_EDGE);
    const hidden = { top: 0, bottom: 0, left: 0, right: 0, width: 0 };
    expect(menuPosition({ rect: hidden, layoutWidth: 0, view: VIEW, menuHeight: 54, rtl: false })).toMatchObject({ top: MENU_GAP, right: 1280 });
  });
});
