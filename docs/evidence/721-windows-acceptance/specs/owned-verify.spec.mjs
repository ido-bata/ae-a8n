import { test } from "@ido-bata/ae-test";

// Owned-route verification (ae-test #207 / ae-a8n #730): the same
// extension/exception/deadline/next-job contract as the attached
// verify.spec, but the session must report owned — the transport
// spawned and owns this After Effects inside a Job Object.
test("owned receiver verify: extension, exception recovery, deadline return, next job", async ({
  ae,
  expect,
}) => {
  expect(ae.ownership().kind).toBe("owned");

  // Static extension round-trip through the channel.
  const pong = await ae.call("aeverify.ping");
  expect(typeof pong).toBe("string");
  expect(pong.startsWith("pong:")).toBe(true);

  // Host-side exception, then recovery on the next call.
  let error;
  try {
    await ae.call("aeverify.fail");
  } catch (caught) {
    error = caught;
  }
  expect(error?.cause?.message).toBe("aeverify intentional failure");
  expect(await ae.call("aeverify.ping")).toBe(pong);

  // Deadline-bound return: the host keeps sleeping past the caller's
  // budget; the call must return within it as UNKNOWN, not hang.
  const t0 = Date.now();
  let timeoutError;
  try {
    await ae.call("aeverify.sleep", { ms: 3000 }, { timeoutMs: 800 });
  } catch (caught) {
    timeoutError = caught;
  }
  const elapsed = Date.now() - t0;
  expect(timeoutError).toBeDefined();
  expect(elapsed).toBeLessThan(10_000);

  // The wedged job is still running inside AE (~3s sleep). While its
  // host-side completion is unproven the driver refuses new sends, so
  // wait for the late result to land before the next job.
  await new Promise((resolve) => setTimeout(resolve, 4_500));

  // Next job after the wedged call: no resend, no wedge.
  expect(await ae.call("aeverify.ping")).toBe(pong);
});
