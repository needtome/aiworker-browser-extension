export function visibleFrameOrigin(frameOrigin, topOrigin) {
  const frame = typeof frameOrigin === "string" ? frameOrigin.replace(/\s+/g, " ").trim().slice(0, 300) : "";
  const site = typeof topOrigin === "string" ? topOrigin.replace(/\s+/g, " ").trim().slice(0, 300) : "";
  return frame && frame !== site ? frame : "";
}
