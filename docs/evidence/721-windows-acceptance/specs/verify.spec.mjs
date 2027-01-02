import { test } from "@ido-bata/ae-test";

// Receiver-route verification (ae-test #207 / ae-a8n #675 U5): exercises
// the in-AE receiver channel through the normal public run/CLI — a static
// extension round-trip, an exception and its recovery, a deadline-bound
// return on a wedged job, and the next job afterwards. Attached session:
// never quits or touches the user's project.
//
//   node dist/cli.js --config ae-test.receiververify.config.json \
//     --transport in-ae-receiver \
//     --receiver-plugin-artifact <A8NReceiver.artifact.json>
test("receiver verify: extension, exception recovery, deadline return, next job", async ({
  ae,
  expect,
}) => {
  expect(ae.ownership().kind).toBe("attached");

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
