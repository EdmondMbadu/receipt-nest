/** Preserve service identity. A parent brand is not an alias for every service. */
export function cleanEmailMerchantName(rawName: string): string {
  return rawName.replace(/\s+#\d+$/, "").replace(/\s+/g, " ").trim();
}

export function matchEmailMerchant(
  rawName: string,
  merchants: Array<{ id: string; canonicalName: string; aliases?: string[] }>
) {
  const name = cleanEmailMerchantName(rawName);
  const key = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  // Search every exact alias before trying harmless punctuation normalization.
  return merchants.find(merchant => [merchant.canonicalName, ...merchant.aliases || []]
    .some(alias => alias.toLowerCase() === name.toLowerCase()))
    || merchants.find(merchant => [merchant.canonicalName, ...merchant.aliases || []]
      .some(alias => key(alias) === key(name)));
}
