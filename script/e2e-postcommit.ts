import assert from "node:assert/strict"
import { exercise } from "./isolated-host"

await exercise(async ({ requests, run }) => {
  const tool = await run("E2E-tool")
  assert.equal(tool.code, 0, tool.error)
  assert.match(tool.out, /fixture answer/)
  assert.equal(requests.length, 2)
  assert.ok(requests[1]!.payload.includes("fixture-content-037"), "Tool content missing from follow-up")
  console.log("PASS OpenCode read tool round trip")
  for (const scenario of ["normal", "late", "switch"]) {
    requests.length = 0
    const result = await run("E2E-" + scenario)
    assert.equal(result.code, scenario === "late" ? 1 : 0, result.error)
    assert.equal(result.out.match(/fixture answer/g)?.length, 1, result.out + result.error)
    assert.doesNotMatch(result.out + result.error, /fixture-private/)
    if (scenario === "late") assert.match(result.error, /interrupted after output started/i)
    const expected = ["Bearer oc_test_first"]
    if (scenario === "switch") expected.push("Bearer oc_test_second")
    assert.deepEqual(requests.map(request => request.auth), expected)
    console.log("PASS", scenario, requests.length, "upstream calls")
  }
})
