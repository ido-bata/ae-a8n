import { test } from "@ido-bata/ae-test";

// Attached-route smoke: bind to the already-running After Effects through
// the receiver channel; never quits or touches the user's project.
test("attached receiver smoke: read-only round-trip", async ({ ae, expect }) => {
  expect(ae.ownership().kind).toBe("attached");
  const info = ae.info();
  expect(typeof info.version).toBe("string");
  expect(await ae.version()).toBe(info.version);
});
