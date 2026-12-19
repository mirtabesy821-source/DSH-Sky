import { installWake } from "./wake.mjs";
// The plugin owns a single short-lived desktop interaction. It deliberately
// does not create, bind, steer or cancel a Harness chat or register chat tools.
export function apply(ctx) {
  installWake(ctx);
}
