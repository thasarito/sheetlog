import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { PrivacyPolicyPage } from "./PrivacyPolicyPage";
import { TermsPage } from "./TermsPage";

vi.mock("../components/LegalLayout", () => ({
  LegalLayout: ({ children }: { children: ReactNode }) => (
    <main>{children}</main>
  ),
}));

describe("Places legal disclosures", () => {
  it("explains what Google receives and what SheetLog persists", () => {
    render(<PrivacyPolicyPage />);

    const copy = document.body.textContent ?? "";
    expect(copy).toContain("Effective date: 2026-12-14");
    expect(copy).toContain("uploads files directly to a private folder");
    expect(copy).toContain("leaves uploaded files in Drive");
    expect(copy).toContain("can permanently erase local or unsynced receipts");
    expect(copy).toContain("precise location");
    expect(copy).toContain(
      "typing at least two characters in an eligible transaction note",
    );
    expect(copy).toContain("directly from your browser to Google Maps");
    expect(copy).toContain(
      "selected place display name, provider, and Place ID",
    );
    expect(copy).toContain(
      "does not persist raw coordinates, formatted addresses, search history, or unselected place suggestions",
    );
    expect(copy).toContain(
      "clears them when the Places session closes or shortly afterward",
    );
    expect(copy).toContain("does not persist");
    expect(copy).toContain("IP address");
    expect(copy).toContain("browser's location permission prompt");
    expect(copy).toContain(
      "does not add a separate in-app location consent flow",
    );
    expect(copy).toContain("stable Google account identifier");
    expect(copy).toContain("currency codes and bounded date ranges");
    expect(copy).toContain("sent directly to Frankfurter");
    expect(copy).toContain("transaction contents are not included");

    expect(screen.getByRole("link", { name: "Google Privacy Policy" })).toHaveAttribute(
      "href",
      "https://policies.google.com/privacy",
    );
  });

  it("applies Google's Maps terms and warns about provider accuracy", () => {
    render(<TermsPage />);

    const copy = document.body.textContent ?? "";
    expect(copy).toContain("Effective date: 2026-08-15");
    expect(copy).toContain("Google Maps content");
    expect(copy).toContain("subject to both");
    expect(copy).toContain("accuracy or availability");

    expect(
      screen.getByRole("link", {
        name: "Google Maps/Google Earth Additional Terms of Service",
      }),
    ).toHaveAttribute("href", "https://maps.google.com/help/terms_maps/");
    expect(screen.getByRole("link", { name: "Google Privacy Policy" })).toHaveAttribute(
      "href",
      "https://policies.google.com/privacy",
    );
  });
});
