// Host half of dsh-rerun-rewind.
//
// The whole feature runs in the Web client (./client.js) on top of the Host's
// own Session fork, model selection, and prompt APIs, so the Host half
// registers nothing. The bundle still needs this entry so the loader has a
// package to activate.
export function apply() {}
