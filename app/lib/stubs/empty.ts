// Stands in for Node's `fs` in browser bundles. @anchor-lang/core's browser build still contains
// `require("fs")` inside `NodeWallet.local()` (it reads a keypair file), which the app never calls.
export {};
