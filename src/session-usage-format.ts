const decimal = new Intl.NumberFormat("en", { useGrouping: false, maximumFractionDigits: 2 });
const small = new Intl.NumberFormat("en", { useGrouping: false, maximumSignificantDigits: 2 });

export function formatSessionTokens(tokens: number): string {
  const millions = tokens / 1_000_000;
  if (millions >= 1_000) return decimal.format(millions / 1_000) + "B";
  const value = (millions < 1 ? small : decimal).format(millions);
  return value === "1000" ? "1B" : value + "M";
}

export function formatCostShare(percent: number | null, unavailable = "—"): string {
  if (percent === null) return unavailable;
  if (percent > 0 && percent < 0.1) return "<0.1%";
  if (percent > 99.9 && percent < 100) return ">99.9%";
  return Number(percent.toFixed(1)) + "%";
}
