// PoC fixture for #462: an extension method that raises a ScriptUI
// Window("dialog") — the measured AX-invisible modal class. The method
// blocks AE's script engine until the dialog is dismissed, so callers
// must treat the call as fire-and-forget.
export default {
  name: "poc-462-dialog-modal",
  version: "1.0.0",
  methods: [
    {
      name: "poc.modal",
      source:
        "function (params) { var w = new Window(\"dialog\", \"poc-462 AX-invisible modal\");" +
        " w.text = \"Unexpected modal injected by poc-462\";" +
        " w.okButtonText = \"OK\"; w.show(); return \"shown\"; }",
    },
    {
      // ExtendScript `confirm()` — earlier measured `AXWindow:<unobservable>`
      // in the ae-devtools S3 PoC, but on AE 2027 / macOS 27.2.1 it vends
      // a full AX dialog (`AXWindow/AXDialog "通知" [No, Yes]`, buttons
      // readable, `source:"ax"`). Kept as the strict-variant probe: the
      // PoC asserts `source != "ax"` so a future AX-invisible confirm is
      // caught, and an AX-visible one is recorded as an honest negative.
      name: "poc.modalNative",
      source:
        "function (params) { confirm(\"poc-462 native AX-invisible modal — Unexpected modal injected by poc-462\");" +
        " return \"dismissed\"; }",
    },
  ],
};
