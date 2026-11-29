import { describe, expect, test } from "bun:test"

/**
 * Mirrors the `/usage` average. The point of the test is the rounding order: averaging per-key raw
 * values must not be replaced by averaging per-platform rounded numbers, which drifts by 0.1.
 */
function combinePercent(values: number[]): number | null {
  if (values.length === 0) return null
  const total = values.reduce((sum, value) => sum + Math.min(100, Math.max(0, value)), 0)
  return Math.round((total / values.length) * 10) / 10
}

describe("combined quota average", () => {
  test("averages raw per-key values, not pre-rounded platform totals", () => {
    // 67 and 0.883995...; averaging the two raw values is 33.94..., one decimal is 33.9.
    expect(combinePercent([67, 0.883995755297947])).toBe(33.9)
  })

  test("a single platform still shows its own average", () => {
    expect(combinePercent([4.43508804])).toBe(4.4)
    expect(combinePercent([1])).toBe(1)
  })

  test("a window nobody reported stays unknown", () => {
    expect(combinePercent([])).toBeNull()
  })
})
