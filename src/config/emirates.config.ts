/**
 * Purpose: UAE emirate codes (Tax Step 1).
 *
 * A UAE store's `address.stateCode` is its emirate. The VAT return (VAT201) reports standard-rated
 * sales per emirate in boxes 1a-1g, so the tax-return report groups a UAE store's sales by it.
 */

export const UAE_EMIRATES: Record<string, { name: string; vat201Box: string }> = {
  AZ: { name: "Abu Dhabi", vat201Box: "1a" },
  DU: { name: "Dubai", vat201Box: "1b" },
  SH: { name: "Sharjah", vat201Box: "1c" },
  AJ: { name: "Ajman", vat201Box: "1d" },
  UQ: { name: "Umm Al Quwain", vat201Box: "1e" },
  RK: { name: "Ras Al Khaimah", vat201Box: "1f" },
  FU: { name: "Fujairah", vat201Box: "1g" },
};

export const UAE_EMIRATE_CODES = Object.keys(UAE_EMIRATES) as [string, ...string[]];
