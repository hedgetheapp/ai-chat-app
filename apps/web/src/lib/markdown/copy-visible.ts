/** No reads outside this rendered block. No fallback document selection or implicit copy. */
export async function copyVisible(
  pre: Pick<HTMLPreElement, "querySelector"> | null,
  clipboard: Pick<Clipboard, "writeText"> | undefined,
): Promise<boolean> {
  try {
    const code = pre?.querySelector(":scope > code");
    if (!code || typeof code.textContent !== "string" || !clipboard) return false;
    await clipboard.writeText(code.textContent);
    return true;
  } catch {
    return false;
  }
}
