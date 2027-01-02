import { test } from "@ido-bata/ae-test";

// Outer-reclaim probe: hold an owned session open so the CLI can be
// killed mid-run; the owned watchdog / Job Object must reclaim AE.
test("owned hang: session held open", async ({ ae, expect }) => {
  expect(ae.ownership().kind).toBe("owned");
  expect(await ae.version()).toBe(ae.info().version);
  await new Promise((resolve) => setTimeout(resolve, 120_000));
});
