// U4 oracle scenario extension — the labelled response-control
// injection for leg B. `u4.slowComp` busy-waits inside AE and only then
// creates the comp, so the driver-side deadline expires while the
// request is genuinely delivered and its mutation lands *after* the
// caller's budget. This is an injection point, not an AE hang: the
// work completes and writes its result like any other request.
export default {
  name: "u4-oracle",
  version: "1.0.0",
  methods: [
    {
      name: "u4.slowComp",
      source: `function (params) {
        var p = params || {};
        var ms = p.ms ? Number(p.ms) : 20000;
        var end = new Date().getTime() + ms;
        while (new Date().getTime() < end) { /* controlled late response */ }
        var name = p.name ? String(p.name) : "U4 slowComp";
        var comp = app.project.items.addComp(
          name,
          p.width ? Number(p.width) : 64,
          p.height ? Number(p.height) : 64,
          1,
          p.duration ? Number(p.duration) : 1,
          p.frameRate ? Number(p.frameRate) : 30
        );
        return { name: String(comp.name), slept: ms };
      }`,
    },
  ],
};
