import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CarrierLabel } from "./carrier-label";

function markup(node: ReactElement): string {
  return renderToStaticMarkup(node).replace(/\b_([A-Za-z]+)_[a-z0-9]+\b/g, "$1");
}

describe("CarrierLabel", () => {
  it("shows the name first and the id as secondary text", () => {
    expect(markup(createElement(CarrierLabel, { id: "sample_line", name: "Sample Line Logistics" }))).toBe(
      '<span class="carrierLabel"><span class="carrierName">Sample Line Logistics</span><span class="carrierSub">sample_line</span></span>',
    );
  });

  it("shows the id alone when there is no name, a blank name, or a name equal to the id", () => {
    const alone = '<span class="carrierLabel"><span class="carrierId">sample_line</span></span>';
    expect(markup(createElement(CarrierLabel, { id: "sample_line" }))).toBe(alone);
    expect(markup(createElement(CarrierLabel, { id: "sample_line", name: null }))).toBe(alone);
    expect(markup(createElement(CarrierLabel, { id: "sample_line", name: "   " }))).toBe(alone);
    expect(markup(createElement(CarrierLabel, { id: "sample_line", name: "sample_line" }))).toBe(alone);
  });

  it("renders a name with markup as text", () => {
    const html = markup(createElement(CarrierLabel, { id: "x", name: "<b>Line</b>" }));
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;b&gt;Line&lt;/b&gt;");
  });
});
