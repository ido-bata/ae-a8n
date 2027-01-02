import { test } from "@ido-bata/ae-test";

// Owned-route one-shot proof (ae-test #207 / ae-a8n #730): the CLI's
// --receiver-owned-instance selection must spawn and own a dedicated
// After Effects, run the spec through the receiver channel, and hand
// every owned resource back inside the teardown contract.
test("owned receiver smoke: owned session round-trip", async ({ ae, expect }) => {
  expect(ae.ownership().kind).toBe("owned");

  const info = ae.info();
  expect(typeof info.version).toBe("string");
  expect(info.version.length).toBeGreaterThan(0);

  expect(await ae.version()).toBe(info.version);
});
