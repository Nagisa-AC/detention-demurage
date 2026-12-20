import { describe, expect, it } from "vitest";
import { isPlaceholderAddress, placeholderAddressesIn } from "./placeholder-address.js";

describe("placeholder addresses", () => {
  it("flags reserved names and passes real domains", () => {
    for (const address of [
      "disputes@tidemark.example",
      "a@b.EXAMPLE",
      "x@host.test",
      "x@nowhere.invalid",
      "x@localhost",
      "x@example.com",
      "x@mail.example.org",
      "x@tidemark.example.",
    ]) {
      expect(isPlaceholderAddress(address), address).toBe(true);
    }
    for (const address of ["audits@tidemarkaudit.com", "ops@examples.com", "a@test-co.com", "a@example.co"]) {
      expect(isPlaceholderAddress(address), address).toBe(false);
    }
  });

  it("finds placeholder addresses in running text", () => {
    expect(placeholderAddressesIn("Write to disputes@tidemark.example or audits@tidemarkaudit.com.")).toEqual(["disputes@tidemark.example"]);
    expect(placeholderAddressesIn("No address here.")).toEqual([]);
  });
});
