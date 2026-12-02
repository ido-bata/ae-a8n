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
  ],
};
