import { describe, expect, it } from "vitest";
import { clampPan, clickTarget, imageFit, isOverview, nearestPage, pageAnchorShift, pdfCurrentPage, pdfFit, pdfMin, stepZoom, zoomAround } from "./zoom";

describe("fit", () => {
  it("never upscales an image past 100% and leaves room for the pill", () => {
    expect(imageFit({ w: 1000, h: 800 }, { w: 400, h: 300 })).toBe(1);
    // (1000-48)/2000 = .476 ; (800-104)/1000 = .696
    expect(imageFit({ w: 1000, h: 800 }, { w: 2000, h: 1000 })).toBeCloseTo(0.476, 3);
    // height-bound: (800-104)/2000 = .348
    expect(imageFit({ w: 1000, h: 800 }, { w: 500, h: 2000 })).toBeCloseTo(0.348, 3);
  });
  it("fits a PDF page width to the stage minus 48, capped at 100%", () => {
    expect(pdfFit(1400)).toBe(1);
    expect(pdfFit(442)).toBeCloseTo(394 / 794, 5);
  });
  it("lets PDFs zoom out to 25% or Fit when that is lower", () => {
    expect(pdfMin(1)).toBe(0.25);
    expect(pdfMin(0.2)).toBe(0.2);
  });
});

describe("stepZoom", () => {
  const image = { min: 0.4, max: 8 };
  it("steps through the table", () => {
    expect(stepZoom(1, 1, image)).toBe(1.5);
    expect(stepZoom(1.5, -1, image)).toBe(1);
    expect(stepZoom(0.4, 1, image)).toBe(0.5);
    expect(stepZoom(3, 1, image)).toBe(4);
    expect(stepZoom(2.5, -1, image)).toBe(2);
  });
  it("clamps at both ends", () => {
    expect(stepZoom(8, 1, image)).toBe(8);
    expect(stepZoom(6, 1, image)).toBe(8);
    expect(stepZoom(0.5, -1, image)).toBe(0.4);
    expect(stepZoom(0.4, -1, image)).toBe(0.4);
  });
});

describe("clickTarget", () => {
  it("zooms a fitted view to max(2×fit, 100%) and a zoomed view back to fit", () => {
    expect(clickTarget(0.25, 0.25)).toBe(1);
    expect(clickTarget(0.8, 0.8)).toBe(1.6);
    expect(clickTarget(1, 0.25)).toBe(0.25);
  });
});

describe("pan", () => {
  const stage = { w: 1000, h: 800 };
  const natural = { w: 2000, h: 1000 };
  it("keeps the image edge from leaving the stage edge", () => {
    // 200% → 4000×2000: max offsets (4000-1000)/2 = 1500, (2000-800)/2 = 600
    expect(clampPan({ tx: 9999, ty: -9999 }, 2, natural, stage)).toEqual({ tx: 1500, ty: -600 });
    expect(clampPan({ tx: 10, ty: 10 }, 2, natural, stage)).toEqual({ tx: 10, ty: 10 });
  });
  it("centres an image smaller than the stage", () => {
    expect(clampPan({ tx: 50, ty: 50 }, 0.25, natural, stage)).toEqual({ tx: 0, ty: 0 });
  });
});

describe("zoomAround", () => {
  const stage = { w: 1000, h: 800 };
  const natural = { w: 2000, h: 1000 };
  it("keeps the point under the pointer in place", () => {
    // fit .5 → 1000×500, centred. Zoom to 1 around a point 100px right of centre.
    const view = zoomAround({ s: 0.5, tx: 0, ty: 0 }, 1, { x: 100, y: 0 }, natural, stage);
    expect(view.s).toBe(1);
    expect(view.tx).toBe(-100); // point at +100 stays at +100: 100 - (100-0)*2 = -100
    expect(view.ty).toBe(0);
  });
});

describe("overview", () => {
  it("starts once two pages fit side by side", () => {
    // two pages + 16 gap must fit in stage-48: at 25%: 2*198.5+16 = 413 <= 952
    expect(isOverview(0.25, 1000)).toBe(true);
    expect(isOverview(0.5, 1000)).toBe(true); // 794+16 = 810 <= 952
    // boundary: 794*s*2+16 <= 952 -> s <= .5896
    expect(isOverview(0.58, 1000)).toBe(true);
    expect(isOverview(0.6, 1000)).toBe(false);
  });
});

describe("pdfCurrentPage", () => {
  it("is the last page whose top is above the viewport middle", () => {
    const tops = [8, 1100, 2200, 3300];
    expect(pdfCurrentPage(tops, 0, 800)).toBe(1);
    expect(pdfCurrentPage(tops, 900, 800)).toBe(2); // mid 1300
    expect(pdfCurrentPage(tops, 2000, 800)).toBe(3); // mid 2400
  });
});

describe("pageAnchorShift", () => {
  it("scrolls so a point at the centre of a centred page stays under the pointer", () => {
    // 1440px stage, 100% page (794) centred at left=323; zoom to 200% => width 1588 laid out from left=-? (scroll 0, overflow)
    // before: page x 323..1117, pointer at 720 => fraction 397/794 = 0.5. after: width 1588 starts at 8 (padding) => centre at 802.
    const shift = pageAnchorShift({ left: 323, top: 100, width: 794, height: 1123 }, { left: 8, top: 100, width: 1588, height: 2246 }, { x: 720, y: 100 });
    expect(shift.dx).toBe(82);
    expect(shift.dy).toBe(0);
  });
});

describe("nearestPage", () => {
  const row = [{ left: 100, top: 0, width: 300, height: 400 }, { left: 416, top: 0, width: 300, height: 400 }];
  it("picks the second page of a grid row when the pointer is over it", () => {
    expect(nearestPage(row, { x: 560, y: 200 })).toBe(1);
  });
  it("picks the nearest page when the pointer is in the gap or below", () => {
    expect(nearestPage(row, { x: 410, y: 200 })).toBe(1);
    expect(nearestPage(row, { x: 120, y: 900 })).toBe(0);
  });
});
